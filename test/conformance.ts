/**
 * Drives the shim with the same client n8n uses, through every call n8n makes.
 *
 *   node test/conformance.ts                      # starts a shim with the Docker backend
 *   SHIM_URL=https://... SHIM_API_KEY=... node test/conformance.ts   # tests a running shim
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { SandboxClient, SandboxServiceError } from "@n8n/sandbox-client";
import { DockerBackend } from "../src/backends/docker.ts";
import { createShim } from "../src/server.ts";
import { JsonFileStore } from "../src/store.ts";

const HOME = "/home/user";
const WS = `${HOME}/workspace`;

let baseUrl = process.env.SHIM_URL ?? "";
let apiKey = process.env.SHIM_API_KEY ?? "";
const inProcess = !baseUrl;
let stopShim = async () => {};

if (inProcess) {
  apiKey = randomUUID();
  const server = createShim({
    apiKey,
    backend: new DockerBackend({
      image: process.env.SHIM_DOCKER_IMAGE ?? "ghcr.io/n8n-io/n8n-sandbox-service-sandbox:1.18.0",
    }),
    store: await JsonFileStore.open(),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stopShim = () => new Promise((r) => server.close(() => r()));
}

// No retries, so a wrong answer is seen at once rather than hidden by a retry.
const client = new SandboxClient({ baseUrl, apiKey, retry: { attempts: 0 } });
const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const created = new Set<string>();

async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
  const started = Date.now();
  try {
    const detail = (await fn()) ?? "";
    results.push({ name, ok: true, detail });
    console.log(`PASS  ${name} (${Date.now() - started} ms)${detail ? `  ${detail}` : ""}`);
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    results.push({ name, ok: false, detail });
    console.log(`FAIL  ${name}  ${detail}`);
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function expectStatus(promise: Promise<unknown>, status: number): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert(error instanceof SandboxServiceError, `expected SandboxServiceError, got ${String(error)}`);
    assert(error.status === status, `expected ${status}, got ${error.status} (${error.message})`);
    return `${status} "${error.message}"`;
  }
  throw new Error(`expected ${status}, got success`);
}

async function rawCreate(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/sandboxes`, {
    method: "POST",
    headers: { "x-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const id = randomUUID();
const exec = (command: string, extra: Partial<Parameters<SandboxClient["exec"]>[1]> = {}) =>
  client.exec(id, { command, timeoutMs: 60_000, ...extra });

console.log(`shim: ${baseUrl} (${inProcess ? "in-process, docker backend" : "remote"})`);
console.log(`sandbox id: ${id}\n`);

// --- service and auth ---
await check("GET /healthz without a key", async () => {
  const res = await fetch(`${baseUrl}/healthz`);
  assert(res.status === 200, `status ${res.status}`);
  return JSON.stringify(await res.json());
});
await check("wrong API key is rejected", async () => {
  const bad = new SandboxClient({ baseUrl, apiKey: "wrong", retry: { attempts: 0 } });
  return expectStatus(bad.getSandbox(id), 401);
});
await check("missing API key is rejected", async () => {
  const res = await fetch(`${baseUrl}/sandboxes`, { method: "POST" });
  assert(res.status === 401, `status ${res.status}`);
});

// --- lifecycle ---
await check("createSandbox with a caller-chosen UUID (201)", async () => {
  const { status, json } = await rawCreate({ id, egress: "public" });
  created.add(id);
  assert(status === 201, `status ${status}: ${JSON.stringify(json)}`);
  assert(json.id === id && json.egress === "public" && json.status === "running", JSON.stringify(json));
  return JSON.stringify(json);
});
await check("createSandbox again reconnects (200, same sandbox)", async () => {
  const { status } = await rawCreate({ id, egress: "public" });
  assert(status === 200, `status ${status}`);
  const rec = await client.createSandbox({ id, egress: "public" });
  assert(rec.id === id && rec.egress === "public", JSON.stringify(rec));
  return "raw 200, SDK record ok";
});
await check("createSandbox with another egress is refused (409)", () =>
  expectStatus(client.createSandbox({ id, egress: "none" }), 409),
);
await check("createSandbox with an invalid id is refused (400)", () =>
  expectStatus(client.createSandbox({ id: "NOT-A-UUID", egress: "public" }), 400),
);
await check("getSandbox", async () => {
  const rec = await client.getSandbox(id);
  assert(rec.id === id && rec.status === "running" && rec.createdAt > 0, JSON.stringify(rec));
  return `status=${rec.status} ephemeral=${rec.ephemeral}`;
});
await check("createSandbox without an id generates one, deleteSandbox removes it", async () => {
  const rec = await client.createSandbox({ egress: "public" });
  created.add(rec.id);
  assert(/^[0-9a-f-]{36}$/.test(rec.id), rec.id);
  await client.deleteSandbox(rec.id);
  created.delete(rec.id);
  await expectStatus(client.getSandbox(rec.id), 404);
  return rec.id;
});
await check("two concurrent creates with one id give one sandbox", async () => {
  const other = randomUUID();
  created.add(other);
  const [a, b] = await Promise.all([
    rawCreate({ id: other, egress: "public" }),
    rawCreate({ id: other, egress: "public" }),
  ]);
  const statuses = [a.status, b.status].sort().join(",");
  assert(statuses === "200,201", `statuses ${statuses}`);
  await client.deleteSandbox(other);
  created.delete(other);
  return statuses;
});

// --- exec ---
await check("exec streams stdout and stderr as they happen", async () => {
  const seen: Array<{ stream: string; data: string; at: number }> = [];
  const t0 = Date.now();
  const result = await exec("echo first; echo oops >&2; sleep 2; echo second", {
    onStdout: (data) => seen.push({ stream: "out", data, at: Date.now() - t0 }),
    onStderr: (data) => seen.push({ stream: "err", data, at: Date.now() - t0 }),
  });
  assert(result.exitCode === 0 && result.success, JSON.stringify(result));
  assert(result.stdout === "first\nsecond\n", JSON.stringify(result.stdout));
  assert(result.stderr === "oops\n", JSON.stringify(result.stderr));
  const first = seen.find((e) => e.data.startsWith("first"));
  const second = seen.find((e) => e.data.startsWith("second"));
  assert(first && second, JSON.stringify(seen));
  // Buffered output would arrive all at once at the end.
  assert(second.at - first.at >= 1500, `chunks ${first.at} ms and ${second.at} ms apart less than 1.5 s`);
  return `first chunk at ${first.at} ms, second at ${second.at} ms`;
});
await check("exec non-zero exit", async () => {
  const result = await exec("echo bye; exit 3");
  assert(result.exitCode === 3 && !result.success && result.stdout === "bye\n", JSON.stringify(result));
  return `exitCode=${result.exitCode}`;
});
await check("exec env and workdir", async () => {
  const result = await exec('printf "%s %s" "$GREETING" "$(pwd)"', { env: { GREETING: "hi" }, workdir: WS });
  // The daemon ends unterminated output with a newline.
  assert(result.stdout === `hi ${WS}\n`, JSON.stringify(result.stdout));
  return JSON.stringify(result.stdout);
});
await check("exec timeout", async () => {
  const result = await exec("sleep 20", { timeoutMs: 1000 });
  assert(result.timedOut && !result.success, JSON.stringify(result));
  return `timedOut=${result.timedOut} killed=${result.killed} exitCode=${result.exitCode} in ${result.executionTimeMs} ms`;
});
await check("exec abort stops the stream and kills the command", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 1000);
  const t0 = Date.now();
  let threw = "";
  try {
    await exec("sleep 37", { abortSignal: controller.signal });
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error);
  }
  assert(threw, "exec resolved instead of rejecting");
  assert(Date.now() - t0 < 5000, `abort took ${Date.now() - t0} ms`);
  // The SDK deletes the execution in the background; give it a moment.
  await new Promise((r) => setTimeout(r, 1000));
  // The image has no ps, so read /proc. Only a process whose command line starts with sleep counts.
  const ps = await exec(
    `for p in /proc/[0-9]*; do c=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null); case "$c" in "sleep 37"*) echo "$p";; esac; done`,
  );
  assert(ps.stdout.trim() === "", `still running: ${ps.stdout.trim()}`);
  return `rejected with "${threw}"; no sleep left`;
});
await check("exec with large output (about 2 MiB)", async () => {
  const result = await exec("head -c 1500000 /dev/zero | base64 -w 0; echo");
  assert(result.success && result.stdout.length === 2_000_001, `length ${result.stdout.length}`);
  return `${result.stdout.length} bytes`;
});

// --- files ---
const dir = `${HOME}/conformance`;
await check("mkdir recursive", async () => {
  await client.mkdir(id, `${dir}/a/b`, true);
  const st = await client.stat(id, `${dir}/a/b`);
  assert(st.type === "directory", JSON.stringify(st));
});
await check("writeFile then readFile (text)", async () => {
  await client.writeFile(id, `${dir}/hello.txt`, "hello\n");
  const text = (await client.readFile(id, `${dir}/hello.txt`)).toString();
  assert(text === "hello\n", JSON.stringify(text));
});
await check("writeFile overwrite=false on an existing file fails", async () =>
  // Status checked loosely: any 4xx means the daemon refused it.
  {
    try {
      await client.writeFile(id, `${dir}/hello.txt`, "x", false);
    } catch (error) {
      assert(error instanceof SandboxServiceError && error.status >= 400 && error.status < 500, String(error));
      return `${error.status} "${error.message}"`;
    }
    throw new Error("overwrite=false succeeded");
  },
);
await check("writeFile then readFile (binary, 5 MiB)", async () => {
  const data = Buffer.alloc(5 * 1024 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7919) & 0xff;
  await client.writeFile(id, `${dir}/blob.bin`, data);
  const back = await client.readFile(id, `${dir}/blob.bin`);
  assert(back.equals(data), `got ${back.length} bytes, content differs`);
  return `${back.length} bytes`;
});
await check("appendFile", async () => {
  await client.appendFile(id, `${dir}/hello.txt`, "world\n");
  const text = (await client.readFile(id, `${dir}/hello.txt`)).toString();
  assert(text === "hello\nworld\n", JSON.stringify(text));
});
await check("writeFiles (gzip tar to /)", async () => {
  await client.writeFiles(id, [
    { path: `${dir}/tar/one.txt`, content: "one" },
    { path: `${dir}/tar/deep/two.txt`, content: Buffer.from("two") },
    { path: `${dir}/tar/three.json`, content: '{"n":3}' },
  ]);
  const two = (await client.readFile(id, `${dir}/tar/deep/two.txt`)).toString();
  assert(two === "two", two);
  const owner = await exec(`stat -c %U ${dir}/tar/deep/two.txt`);
  return `owner ${owner.stdout.trim()}`;
});
await check("listFiles (flat, recursive, extension)", async () => {
  const flat = await client.listFiles(id, { path: `${dir}/tar` });
  const names = flat.map((f) => `${f.name}${f.isDir ? "/" : ""}`).sort();
  assert(names.join(",") === "deep/,one.txt,three.json", names.join(","));
  const deep = await client.listFiles(id, { path: `${dir}/tar`, recursive: true });
  assert(deep.some((f) => f.name.endsWith("two.txt")), JSON.stringify(deep));
  const json = await client.listFiles(id, { path: `${dir}/tar`, recursive: true, extension: ".json" });
  // The daemon's extension filter keeps directories.
  const jsonNames = json.map((f) => f.name).sort().join(",");
  assert(jsonNames === "deep,three.json", jsonNames);
  return `flat=${names.join(",")} recursive=${deep.length} extension=${jsonNames}`;
});
await check("stat a file", async () => {
  const st = await client.stat(id, `${dir}/hello.txt`);
  assert(st.type === "file" && st.size === 12 && st.modifiedAt, JSON.stringify(st));
  return JSON.stringify(st);
});
await check("copyFile (file and recursive dir)", async () => {
  await client.copyFile(id, { src: `${dir}/hello.txt`, dest: `${dir}/copy.txt` });
  await client.copyFile(id, { src: `${dir}/tar`, dest: `${dir}/tar-copy`, recursive: true });
  const text = (await client.readFile(id, `${dir}/tar-copy/deep/two.txt`)).toString();
  assert(text === "two", text);
});
await check("moveFile", async () => {
  await client.moveFile(id, { src: `${dir}/copy.txt`, dest: `${dir}/moved.txt` });
  await expectStatus(client.stat(id, `${dir}/copy.txt`), 404);
  const text = (await client.readFile(id, `${dir}/moved.txt`)).toString();
  assert(text === "hello\nworld\n", text);
});
await check("deleteFile (file, then recursive dir)", async () => {
  await client.deleteFile(id, `${dir}/moved.txt`);
  await client.deleteFile(id, `${dir}/tar-copy`, { recursive: true });
  await expectStatus(client.stat(id, `${dir}/tar-copy`), 404);
});
await check("readFile of a missing file is 404 but the sandbox stays (n8n does not recreate)", async () => {
  const detail = await expectStatus(client.readFile(id, `${dir}/nope.txt`), 404);
  const rec = await client.getSandbox(id);
  assert(rec.id === id, "getSandbox failed");
  return detail;
});

// --- a workload like the Assistant's ---
await check("npm install and run a node script in the workspace", async () => {
  const project = `${WS}/byos-check`;
  await client.writeFiles(id, [
    {
      path: `${project}/package.json`,
      content: JSON.stringify({ name: "byos-check", private: true, type: "module" }),
    },
    {
      path: `${project}/index.mjs`,
      content: 'import ms from "ms";\nconsole.log(JSON.stringify({ node: process.version, twoDays: ms("2d") }));\n',
    },
  ]);
  const install = await exec("npm install --no-audit --no-fund ms@2.1.3", { workdir: project, timeoutMs: 180_000 });
  assert(install.success, `npm install exit ${install.exitCode}: ${install.stderr.slice(-500)}`);
  const run = await exec("node index.mjs", { workdir: project });
  assert(run.success && run.stdout.includes('"twoDays":172800000'), `${run.exitCode} ${run.stdout} ${run.stderr}`);
  const tsc = await exec("tsc --version && ls node_modules | head -5 | tr '\\n' ' '", { workdir: WS });
  return `${run.stdout.trim()}; ${tsc.stdout.trim().replace(/\n/g, "; ")}`;
});

// --- deletion and the n8n recovery path ---
await check("deleteSandbox, then exec is 404 and getSandbox is 404", async () => {
  await client.deleteSandbox(id);
  created.delete(id);
  const a = await expectStatus(exec("true"), 404);
  const b = await expectStatus(client.getSandbox(id), 404);
  await client.deleteSandbox(id); // the SDK treats 404 as done
  return `exec ${a}; get ${b}`;
});
await check("recreate under the same id after delete (what n8n does after a 404)", async () => {
  const rec = await client.createSandbox({ id, egress: "public" });
  created.add(id);
  const gone = await expectStatus(client.stat(id, `${dir}/hello.txt`), 404);
  return `new sandbox ${rec.id}; old files gone (${gone})`;
});
if (inProcess) {
  await check("sandbox removed behind the shim's back reads as 404", async () => {
    execFileSync("docker", ["rm", "-f", `byos-sbx-${id}`], { stdio: "ignore" });
    const a = await expectStatus(exec("true"), 404);
    const b = await expectStatus(client.getSandbox(id), 404);
    created.delete(id);
    return `exec ${a}; get ${b}`;
  });
  await check('egress "none" is refused by the docker backend (400)', () =>
    expectStatus(client.createSandbox({ id: randomUUID(), egress: "none" }), 400),
  );
}

// --- clean up ---
for (const left of created) await client.deleteSandbox(left).catch(() => {});
await stopShim();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
