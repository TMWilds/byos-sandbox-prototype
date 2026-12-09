import assert from "node:assert/strict";
import { test } from "node:test";
import { MicrovmBackend, type MicrovmApi } from "../src/backends/microvm.ts";
import { HttpError, type SandboxRow } from "../src/types.ts";

/** Records each command by class name and answers from a table of handlers. */
function fakeApi(handlers: Record<string, (input: any) => any>) {
  const calls: Array<{ name: string; input: any }> = [];
  const api: MicrovmApi = {
    async send(command: any) {
      const name = command.constructor.name.replace(/Command$/, "");
      calls.push({ name, input: command.input });
      const handler = handlers[name];
      if (!handler) throw new Error(`unexpected ${name}`);
      return handler(command.input);
    },
  };
  return { api, calls };
}

function notFound(): Error {
  return Object.assign(new Error("not found"), { name: "ResourceNotFoundException" });
}

const row = (ref: string): SandboxRow => ({
  id: "0b8e7c1a-2f6d-4b55-9a3e-6c1d2e3f4a5b",
  ref,
  egress: "public",
  ephemeral: false,
  createdAt: 0,
  lastActiveAt: 0,
});

test("create runs a MicroVM with auto-resume and the 8 hour limit", async () => {
  const { api, calls } = fakeApi({
    RunMicrovm: () => ({ microvmId: "mvm-1", state: "PENDING", endpoint: "mvm-1.lambda-microvm.us-east-1.on.aws" }),
  });
  const backend = new MicrovmBackend(api, { imageArn: "arn:image" });
  const { ref } = await backend.create("id", { egress: "public", ephemeral: false });
  assert.equal(ref, "mvm-1");
  const input = calls[0].input;
  assert.equal(input.imageIdentifier, "arn:image");
  assert.equal(input.maximumDurationInSeconds, 28_800);
  assert.deepEqual(input.idlePolicy, {
    maxIdleDurationSeconds: 900,
    suspendedDurationSeconds: 3_600,
    autoResumeEnabled: true,
  });
  assert.equal(input.egressNetworkConnectors, undefined);
  assert.ok(input.clientToken);
});

test("an ephemeral sandbox is terminated rather than kept suspended", async () => {
  const { api, calls } = fakeApi({ RunMicrovm: () => ({ microvmId: "mvm-2" }) });
  await new MicrovmBackend(api, { imageArn: "a" }).create("id", { egress: "public", ephemeral: true });
  assert.equal(calls[0].input.idlePolicy.suspendedDurationSeconds, 0);
});

test('egress "none" needs a connector, and uses it when set', async () => {
  const { api, calls } = fakeApi({ RunMicrovm: () => ({ microvmId: "mvm-3" }) });
  await assert.rejects(
    new MicrovmBackend(api, { imageArn: "a" }).create("id", { egress: "none", ephemeral: false }),
    (e: unknown) => e instanceof HttpError && e.status === 400,
  );
  await new MicrovmBackend(api, { imageArn: "a", noEgressConnectorArn: "arn:conn" }).create("id", {
    egress: "none",
    ephemeral: false,
  });
  assert.deepEqual(calls[0].input.egressNetworkConnectors, ["arn:conn"]);
});

test("status maps MicroVM states, and a missing MicroVM is gone", async () => {
  const states: Record<string, string> = { a: "PENDING", b: "RUNNING", c: "SUSPENDED", d: "SUSPENDING", e: "TERMINATING", f: "TERMINATED" };
  const { api } = fakeApi({
    GetMicrovm: ({ microvmIdentifier }) => {
      if (microvmIdentifier === "missing") throw notFound();
      return { state: states[microvmIdentifier] };
    },
  });
  const backend = new MicrovmBackend(api, { imageArn: "a" });
  const got = await Promise.all(["a", "b", "c", "d", "e", "f", "missing"].map((r) => backend.status(row(r))));
  assert.deepEqual(got, ["running", "running", "stopped", "stopped", "gone", "gone", "gone"]);
});

test("endpoint mints a token for the daemon port, caches it and renews it near expiry", async () => {
  let now = 1_000_000;
  let minted = 0;
  const { api, calls } = fakeApi({
    GetMicrovm: () => ({ state: "RUNNING", endpoint: "mvm-4.lambda-microvm.us-east-1.on.aws" }),
    CreateMicrovmAuthToken: () => ({ authToken: { "X-aws-proxy-auth": `tok-${++minted}` } }),
  });
  const backend = new MicrovmBackend(api, { imageArn: "a", now: () => now });

  const first = await backend.endpoint(row("mvm-4"));
  assert.equal(first.baseUrl, "https://mvm-4.lambda-microvm.us-east-1.on.aws");
  assert.deepEqual(first.headers, { "X-aws-proxy-auth": "tok-1", "X-aws-proxy-port": "8081" });
  const tokenCall = calls.find((c) => c.name === "CreateMicrovmAuthToken")!;
  assert.deepEqual(tokenCall.input.allowedPorts, [{ port: 8081 }]);
  assert.equal(tokenCall.input.expirationInMinutes, 30);

  now += 20 * 60_000;
  assert.equal((await backend.endpoint(row("mvm-4"))).headers["X-aws-proxy-auth"], "tok-1");
  now += 6 * 60_000; // 4 minutes left
  assert.equal((await backend.endpoint(row("mvm-4"))).headers["X-aws-proxy-auth"], "tok-2");
  assert.equal(calls.filter((c) => c.name === "GetMicrovm").length, 1);
});

test("endpoint of a terminated MicroVM is 404, so n8n recreates the sandbox", async () => {
  const { api } = fakeApi({ GetMicrovm: () => ({ state: "TERMINATED" }) });
  await assert.rejects(
    new MicrovmBackend(api, { imageArn: "a" }).endpoint(row("mvm-5")),
    (e: unknown) => e instanceof HttpError && e.status === 404,
  );
});

test("delete terminates, and treats a missing MicroVM as done", async () => {
  const { api, calls } = fakeApi({
    TerminateMicrovm: ({ microvmIdentifier }) => {
      if (microvmIdentifier === "missing") throw notFound();
      return {};
    },
  });
  const backend = new MicrovmBackend(api, { imageArn: "a" });
  await backend.delete(row("mvm-6"));
  await backend.delete(row("missing"));
  assert.deepEqual(calls.map((c) => c.input.microvmIdentifier), ["mvm-6", "missing"]);
});
