export type EgressMode = "public" | "none";

/** What the shim remembers about one sandbox. The backend never sees the API shape. */
export interface SandboxRow {
  /** The id n8n uses: a lowercase UUID. */
  id: string;
  /** The backend's own handle, such as a container name or a MicroVM id. */
  ref: string;
  egress: EgressMode;
  ephemeral: boolean;
  /** Unix seconds. */
  createdAt: number;
  /** Unix seconds. */
  lastActiveAt: number;
}

export type BackendStatus = "running" | "stopped" | "gone";

/** Where and how to reach the daemon inside one sandbox. */
export interface Endpoint {
  /** Base URL of the daemon, without a trailing slash, such as `http://127.0.0.1:49153`. */
  baseUrl: string;
  /** Headers to add to every request to the daemon, such as auth for a platform proxy. */
  headers: Record<string, string>;
}

export interface CreateOptions {
  egress: EgressMode;
  ephemeral: boolean;
}

/** A thrown error with an HTTP status the shim passes to the client. */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A runtime that can run the sandbox image. The shim owns ids, auth and the API shape. */
export interface Backend {
  readonly name: string;
  /** Starts a sandbox and returns its backend handle. May return before the daemon answers. */
  create(id: string, opts: CreateOptions): Promise<{ ref: string }>;
  /** Reports what the runtime knows. `gone` means it will never answer again. */
  status(row: SandboxRow): Promise<BackendStatus>;
  /** Stops and removes the sandbox. Must succeed when it is already gone. */
  delete(row: SandboxRow): Promise<void>;
  /** Where to send daemon requests. May wake a stopped sandbox first. */
  endpoint(row: SandboxRow): Promise<Endpoint>;
}

/** The id map. The platform cannot hold the n8n id for us, so the shim must. */
export interface Store {
  get(id: string): SandboxRow | undefined;
  put(row: SandboxRow): Promise<void>;
  delete(id: string): Promise<void>;
  list(): SandboxRow[];
  /** Records activity. Cheap: it need not persist at once. */
  touch(id: string): void;
}
