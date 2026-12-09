/**
 * Runs each sandbox as an AWS Lambda MicroVM. UNVERIFIED against AWS: written
 * from the API model in @aws-sdk/client-lambda-microvms and the Lambda
 * developer guide, and unit-tested with a fake client only.
 */
import { randomUUID } from "node:crypto";
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  RunMicrovmCommand,
  TerminateMicrovmCommand,
} from "@aws-sdk/client-lambda-microvms";
import type { Backend, BackendStatus, CreateOptions, Endpoint, SandboxRow } from "../types.ts";
import { HttpError } from "../types.ts";

/** The one method of the SDK client the backend uses, so tests can pass a fake. */
export interface MicrovmApi {
  send(command: unknown): Promise<any>;
}

export interface MicrovmBackendOptions {
  /** Image ARN from create-microvm-image. */
  imageArn: string;
  imageVersion?: string;
  executionRoleArn?: string;
  /** The port the sandbox daemon listens on inside the MicroVM. */
  daemonPort?: number;
  /** Lambda's hard limit is 28800 (8 hours), counting suspended time. */
  maxDurationSeconds?: number;
  /** Idle time before Lambda suspends the MicroVM. At least 60. */
  idleSuspendSeconds?: number;
  /** Time suspended before Lambda terminates it. */
  suspendedTerminateSeconds?: number;
  /**
   * Egress connector ARN for `egress: "none"`: a VPC connector whose subnets have
   * no route out. Without it, a create that asks for `none` is refused.
   */
  noEgressConnectorArn?: string;
  /** Token lifetime in minutes. Lambda allows at most 60. */
  tokenMinutes?: number;
  now?: () => number;
}

interface Cached {
  host: string;
  token: string;
  expiresAt: number;
}

const DEFAULTS = {
  daemonPort: 8081,
  maxDurationSeconds: 28_800,
  idleSuspendSeconds: 900,
  suspendedTerminateSeconds: 3_600,
  tokenMinutes: 30,
  now: Date.now,
};

const GONE_STATES = new Set(["TERMINATING", "TERMINATED"]);
const STOPPED_STATES = new Set(["SUSPENDING", "SUSPENDED"]);

export class MicrovmBackend implements Backend {
  readonly name = "microvm";
  private readonly api: MicrovmApi;
  private readonly opts: MicrovmBackendOptions & typeof DEFAULTS;
  private readonly cache = new Map<string, Cached>();

  constructor(api: MicrovmApi, opts: MicrovmBackendOptions) {
    this.api = api;
    // Drop undefined values, so an unset env var keeps the default.
    const set = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined));
    this.opts = { ...DEFAULTS, ...set } as MicrovmBackendOptions & typeof DEFAULTS;
  }

  static fromEnv(env: NodeJS.ProcessEnv): MicrovmBackend {
    const num = (name: string) => (env[name] ? Number(env[name]) : undefined);
    const imageArn = env.SHIM_MICROVM_IMAGE_ARN;
    if (!imageArn) throw new Error("SHIM_MICROVM_IMAGE_ARN is required for the microvm backend");
    // Region and credentials come from the usual AWS chain (IRSA or Pod Identity on EKS).
    return new MicrovmBackend(new LambdaMicrovmsClient({}), {
      imageArn,
      imageVersion: env.SHIM_MICROVM_IMAGE_VERSION,
      executionRoleArn: env.SHIM_MICROVM_EXECUTION_ROLE_ARN,
      noEgressConnectorArn: env.SHIM_MICROVM_NO_EGRESS_CONNECTOR_ARN,
      daemonPort: num("SHIM_MICROVM_DAEMON_PORT"),
      maxDurationSeconds: num("SHIM_MICROVM_MAX_DURATION_SECONDS"),
      idleSuspendSeconds: num("SHIM_MICROVM_IDLE_SUSPEND_SECONDS"),
      suspendedTerminateSeconds: num("SHIM_MICROVM_SUSPENDED_TERMINATE_SECONDS"),
    });
  }

  async create(_id: string, opts: CreateOptions): Promise<{ ref: string }> {
    let egressNetworkConnectors: string[] | undefined;
    if (opts.egress === "none") {
      if (!this.opts.noEgressConnectorArn) {
        throw new HttpError(400, 'egress "none" needs SHIM_MICROVM_NO_EGRESS_CONNECTOR_ARN');
      }
      egressNetworkConnectors = [this.opts.noEgressConnectorArn];
    }
    const out = await this.api.send(
      new RunMicrovmCommand({
        imageIdentifier: this.opts.imageArn,
        imageVersion: this.opts.imageVersion,
        executionRoleArn: this.opts.executionRoleArn,
        egressNetworkConnectors,
        maximumDurationInSeconds: this.opts.maxDurationSeconds,
        // Suspend when idle and wake on the next request, so a thread that comes
        // back within the window finds its files. Ephemeral sandboxes are not
        // suspended at all: Lambda terminates them once the idle window passes.
        idlePolicy: {
          maxIdleDurationSeconds: this.opts.idleSuspendSeconds,
          suspendedDurationSeconds: opts.ephemeral ? 0 : this.opts.suspendedTerminateSeconds,
          autoResumeEnabled: true,
        },
        // The shim's per-id lock already stops duplicate creates. A fresh token per
        // call lets a recreate under the same n8n id start a new MicroVM.
        clientToken: randomUUID(),
      }),
    );
    if (!out.microvmId) throw new HttpError(502, "RunMicrovm returned no microvmId");
    if (out.endpoint) this.cache.set(out.microvmId, { host: out.endpoint, token: "", expiresAt: 0 });
    return { ref: out.microvmId };
  }

  async status(row: SandboxRow): Promise<BackendStatus> {
    const vm = await this.describe(row.ref);
    if (!vm || GONE_STATES.has(vm.state)) {
      this.cache.delete(row.ref);
      return "gone";
    }
    return STOPPED_STATES.has(vm.state) ? "stopped" : "running";
  }

  async delete(row: SandboxRow): Promise<void> {
    this.cache.delete(row.ref);
    try {
      await this.api.send(new TerminateMicrovmCommand({ microvmIdentifier: row.ref }));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  /**
   * The MicroVM's HTTPS endpoint with a cached auth token. A suspended MicroVM
   * is left for Lambda's auto-resume to wake on the request itself.
   */
  async endpoint(row: SandboxRow): Promise<Endpoint> {
    const now = this.opts.now();
    let cached = this.cache.get(row.ref);
    if (!cached) {
      const vm = await this.describe(row.ref);
      if (!vm || GONE_STATES.has(vm.state)) throw new HttpError(404, "sandbox not found");
      if (!vm.endpoint) throw new HttpError(503, "MicroVM has no endpoint yet");
      cached = { host: vm.endpoint, token: "", expiresAt: 0 };
      this.cache.set(row.ref, cached);
    }
    // Renew five minutes early, so a token never expires under a request in flight
    // that is still being set up. A stream already open is not cut by expiry
    // (assumed; not documented).
    if (cached.expiresAt - now < 5 * 60_000) {
      const out = await this.api
        .send(
          new CreateMicrovmAuthTokenCommand({
            microvmIdentifier: row.ref,
            expirationInMinutes: this.opts.tokenMinutes,
            allowedPorts: [{ port: this.opts.daemonPort }],
          }),
        )
        .catch((error: unknown) => {
          if (isNotFound(error)) throw new HttpError(404, "sandbox not found");
          throw error;
        });
      const token = out.authToken?.["X-aws-proxy-auth"];
      if (!token) throw new HttpError(502, "CreateMicrovmAuthToken returned no X-aws-proxy-auth");
      cached.token = token;
      cached.expiresAt = now + this.opts.tokenMinutes * 60_000;
    }
    const host = cached.host.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    return {
      baseUrl: `https://${host}`,
      headers: {
        "X-aws-proxy-auth": cached.token,
        "X-aws-proxy-port": String(this.opts.daemonPort),
      },
    };
  }

  /** GetMicrovm, or undefined when Lambda no longer knows the id. */
  private async describe(ref: string): Promise<{ state: string; endpoint?: string } | undefined> {
    try {
      const out = await this.api.send(new GetMicrovmCommand({ microvmIdentifier: ref }));
      return { state: String(out.state), endpoint: out.endpoint };
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return (error as { name?: string })?.name === "ResourceNotFoundException";
}
