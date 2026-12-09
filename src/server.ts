import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { Backend, EgressMode, SandboxRow, Store } from "./types.ts";
import { HttpError } from "./types.ts";

export interface ShimOptions {
  apiKey: string;
  backend: Backend;
  store: Store;
  /** How long a create waits for the daemon's /healthz. */
  readyTimeoutMs?: number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CREATE_FIELDS = new Set(["id", "ephemeral", "egress", "volumes"]);
const MAX_CREATE_BODY = 64 * 1024;

/** Response headers that describe one hop and must not be copied to the next. */
const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const agents = {
  "http:": new http.Agent({ keepAlive: true }),
  "https:": new https.Agent({ keepAlive: true }),
};

export function createShim(opts: ShimOptions): http.Server {
  const { backend, store } = opts;
  const log = opts.log ?? (() => {});
  const readyTimeoutMs = opts.readyTimeoutMs ?? 120_000;
  const keyHash = sha256(opts.apiKey);
  const locks = new Map<string, Promise<unknown>>();

  /** Runs lifecycle changes for one id one at a time, so two creates with one id make one sandbox. */
  function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(id, next);
    void next.finally(() => {
      if (locks.get(id) === next) locks.delete(id);
    }).catch(() => {});
    return next;
  }

  function authorised(req: IncomingMessage): boolean {
    const key = req.headers["x-api-key"];
    if (typeof key !== "string" || key.length === 0) return false;
    return timingSafeEqual(sha256(key), keyHash);
  }

  /** The row, or undefined after removing it when the backend says the sandbox is gone. */
  async function liveRow(id: string): Promise<{ row: SandboxRow; status: "running" | "stopped" } | undefined> {
    const row = store.get(id);
    if (!row) return undefined;
    const status = await backend.status(row);
    if (status === "gone") {
      await store.delete(id);
      return undefined;
    }
    return { row, status };
  }

  async function waitHealthy(row: SandboxRow): Promise<void> {
    const deadline = Date.now() + readyTimeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      try {
        const ep = await backend.endpoint(row);
        const res = await fetch(`${ep.baseUrl}/healthz`, {
          headers: ep.headers,
          signal: AbortSignal.timeout(5_000),
        });
        await res.body?.cancel();
        if (res.ok) return;
        lastError = `healthz answered ${res.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new HttpError(503, `sandbox did not become ready: ${lastError}`);
  }

  async function handleCreate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    for (const key of Object.keys(body)) {
      if (!CREATE_FIELDS.has(key)) throw new HttpError(400, `unknown field "${key}"`);
    }
    if (Array.isArray(body.volumes) && body.volumes.length > 0) {
      throw new HttpError(400, "volumes are not supported by this service");
    }
    const id = body.id === undefined ? randomUUID() : body.id;
    if (typeof id !== "string" || !UUID.test(id)) throw new HttpError(400, "invalid sandbox id");
    const egress = (body.egress ?? "public") as EgressMode;
    if (egress !== "public" && egress !== "none") throw new HttpError(400, "invalid egress");
    const ephemeral = body.ephemeral === true;

    await withLock(id, async () => {
      const existing = await liveRow(id);
      if (existing) {
        if (existing.row.egress !== egress) {
          throw new HttpError(409, `sandbox exists with egress "${existing.row.egress}"`);
        }
        sendJson(res, 200, wire(existing.row, existing.status));
        return;
      }
      const { ref } = await backend.create(id, { egress, ephemeral });
      const now = Math.floor(Date.now() / 1000);
      const row: SandboxRow = { id, ref, egress, ephemeral, createdAt: now, lastActiveAt: now };
      await store.put(row);
      try {
        await waitHealthy(row);
      } catch (error) {
        await backend.delete(row).catch(() => {});
        await store.delete(id);
        throw error;
      }
      log("created", { id, ref, egress });
      sendJson(res, 201, wire(row, "running"));
    });
  }

  async function handleGet(id: string, res: ServerResponse): Promise<void> {
    const live = await liveRow(id);
    if (!live) throw notFound();
    sendJson(res, 200, wire(live.row, live.status));
  }

  async function handleDelete(id: string, res: ServerResponse): Promise<void> {
    await withLock(id, async () => {
      const row = store.get(id);
      if (!row) throw notFound();
      await backend.delete(row);
      await store.delete(id);
      log("deleted", { id, ref: row.ref });
      res.writeHead(204).end();
    });
  }

  /** Streams one request to the daemon with `/sandboxes/{id}` removed, and streams the answer back. */
  async function handleProxy(id: string, rest: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const row = store.get(id);
    if (!row) throw notFound();
    const ep = await backend.endpoint(row).catch(async (error: unknown) => {
      if (error instanceof HttpError && error.status === 404) await store.delete(id);
      throw error;
    });
    const target = new URL(ep.baseUrl + rest);

    // Like the real runner: the daemon gets Content-Type and nothing else the caller sent.
    const headers: Record<string, string> = { ...ep.headers };
    if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
    if (req.headers["content-length"]) headers["content-length"] = req.headers["content-length"];

    const transport = target.protocol === "https:" ? https : http;
    await new Promise<void>((resolve) => {
      const upstream = transport.request(
        target,
        { method: req.method, headers, agent: agents[target.protocol as "http:" | "https:"] },
        (upRes) => {
          const status = upRes.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            upRes.resume();
            sendError(res, 502, "daemon returned a redirect");
            return resolve();
          }
          const out: Record<string, string | string[]> = {};
          for (const [name, value] of Object.entries(upRes.headers)) {
            if (value !== undefined && !HOP_HEADERS.has(name)) out[name] = value;
          }
          res.writeHead(status, out);
          res.flushHeaders();
          store.touch(id);
          upRes.pipe(res);
          upRes.on("end", resolve);
          upRes.on("error", () => {
            res.destroy();
            resolve();
          });
        },
      );
      // A client that goes away ends the upstream request too. For exec this only
      // ends the stream: the command keeps running until the SDK deletes it.
      let clientGone = false;
      res.on("close", () => {
        if (res.writableFinished) return;
        clientGone = true;
        upstream.destroy();
      });
      upstream.on("error", async (error) => {
        if (res.headersSent || clientGone) {
          res.destroy();
          return resolve();
        }
        log("daemon unreachable", { id, error: error.message });
        const status = await backend.status(row).catch(() => "running" as const);
        if (status === "gone") {
          await store.delete(id);
          sendError(res, 404, "sandbox not found");
        } else {
          sendError(res, 503, "daemon temporarily unavailable");
        }
        resolve();
      });
      req.pipe(upstream);
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://shim");
    const path = url.pathname;
    if (req.method === "GET" && path === "/healthz") return sendJson(res, 200, { status: "ok" });
    if (!authorised(req)) throw new HttpError(401, "unauthorized");

    if (path === "/sandboxes") {
      if (req.method === "POST") return handleCreate(req, res);
      if (req.method === "GET") return sendJson(res, 200, store.list().map((r) => wire(r, "running")));
      throw new HttpError(405, "method not allowed");
    }

    const match = /^\/sandboxes\/([^/]+)(\/.*)?$/.exec(path);
    if (!match) throw new HttpError(404, "not found");
    const [, id, rest] = match;
    if (!UUID.test(id)) throw new HttpError(400, "invalid sandbox id");
    if (rest === undefined) {
      if (req.method === "GET") return handleGet(id, res);
      if (req.method === "DELETE") return handleDelete(id, res);
      throw new HttpError(405, "method not allowed");
    }
    // Keep the raw query string: the daemon reads path= and friends from it.
    return handleProxy(id, rest + url.search, req, res);
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) log("request failed", { method: req.method, url: req.url, status, error: message });
      if (res.headersSent) res.destroy();
      else sendError(res, status, message);
    });
  });
  // Exec streams can stay open for many minutes.
  server.requestTimeout = 0;
  server.timeout = 0;
  return server;
}

function wire(row: SandboxRow, status: "running" | "stopped") {
  return {
    id: row.id,
    status,
    created_at: row.createdAt,
    last_active_at: row.lastActiveAt,
    ephemeral: row.ephemeral,
    egress: row.egress,
    tenant_id: "__admin__",
  };
}

function notFound(): HttpError {
  return new HttpError(404, "sandbox not found");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message, code: status });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_CREATE_BODY) throw new HttpError(400, "request body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf-8").trim();
  if (!text) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid request body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "invalid request body");
  }
  return body as Record<string, unknown>;
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}
