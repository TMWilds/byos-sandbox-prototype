import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Backend, BackendStatus, CreateOptions, Endpoint, SandboxRow } from "../types.ts";
import { HttpError } from "../types.ts";

const run = promisify(execFile);

export interface DockerBackendOptions {
  /** The sandbox image, such as `ghcr.io/n8n-io/n8n-sandbox-service-sandbox:1.18.0`. */
  image: string;
  /** Host address the published daemon port is reached on. */
  host?: string;
  /** `docker run --memory`, such as `2g`. */
  memory?: string;
}

/**
 * Runs each sandbox as a local container, for the local proof only. The daemon
 * port is published on a random port of the host's loopback interface.
 */
export class DockerBackend implements Backend {
  readonly name = "docker";
  private readonly image: string;
  private readonly host: string;
  private readonly memory: string | undefined;
  /** Daemon URL by container name. Dropped when the container is seen not running. */
  private readonly urls = new Map<string, string>();

  constructor(opts: DockerBackendOptions) {
    this.image = opts.image;
    this.host = opts.host ?? "127.0.0.1";
    this.memory = opts.memory;
  }

  async create(id: string, opts: CreateOptions): Promise<{ ref: string }> {
    // A published port needs a network, so the container cannot also be cut off
    // from the internet. Refuse rather than hand back an open sandbox.
    if (opts.egress === "none") {
      throw new HttpError(400, 'egress "none" is not supported by the docker backend');
    }
    const name = `byos-sbx-${id}`;
    // A container left over from a shim that lost its store would block the name.
    await docker("rm", "-f", name).catch(() => {});
    await docker(
      "run", "-d",
      "--name", name,
      "--label", "byos-sandbox=1",
      "--label", `byos-sandbox-id=${id}`,
      // The same policy the sandbox service's Docker runner applies.
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      ...(this.memory ? ["--memory", this.memory] : []),
      "-p", `${this.host}::8081`,
      this.image,
    );
    return { ref: name };
  }

  async status(row: SandboxRow): Promise<BackendStatus> {
    try {
      const { stdout } = await docker("inspect", "-f", "{{.State.Status}}", row.ref);
      if (stdout.trim() === "running") return "running";
      this.urls.delete(row.ref);
      return "stopped";
    } catch (error) {
      if (/No such object|No such container/i.test(String((error as { stderr?: string }).stderr))) {
        this.urls.delete(row.ref);
        return "gone";
      }
      throw error;
    }
  }

  async delete(row: SandboxRow): Promise<void> {
    this.urls.delete(row.ref);
    await docker("rm", "-f", row.ref).catch(() => {});
  }

  async endpoint(row: SandboxRow): Promise<Endpoint> {
    const cached = this.urls.get(row.ref);
    if (cached) return { baseUrl: cached, headers: {} };
    const status = await this.status(row);
    if (status === "gone") throw new HttpError(404, "sandbox not found");
    // A restarted container gets a new host port, so it is looked up after a start.
    if (status === "stopped") await docker("start", row.ref);
    const { stdout } = await docker("port", row.ref, "8081/tcp");
    const port = /:(\d+)\s*$/m.exec(stdout.trim().split("\n")[0])?.[1];
    if (!port) throw new HttpError(503, "sandbox port is not published yet");
    const baseUrl = `http://${this.host}:${port}`;
    this.urls.set(row.ref, baseUrl);
    return { baseUrl, headers: {} };
  }
}

function docker(...args: string[]) {
  return run("docker", args, { timeout: 60_000 });
}
