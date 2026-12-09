import { DockerBackend } from "./backends/docker.ts";
import { MicrovmBackend } from "./backends/microvm.ts";
import { createShim } from "./server.ts";
import { JsonFileStore } from "./store.ts";
import type { Backend } from "./types.ts";

const env = process.env;

function required(name: string): string {
  const value = env[name];
  if (!value) {
    console.error(`${name} is required`);
    process.exit(1);
  }
  return value;
}

async function backendFromEnv(): Promise<Backend> {
  const kind = env.SHIM_BACKEND ?? "docker";
  if (kind === "docker") {
    return new DockerBackend({
      image: env.SHIM_DOCKER_IMAGE ?? "ghcr.io/n8n-io/n8n-sandbox-service-sandbox:1.18.0",
      host: env.SHIM_DOCKER_HOST,
      memory: env.SHIM_DOCKER_MEMORY,
    });
  }
  if (kind === "microvm") {
    return MicrovmBackend.fromEnv(env);
  }
  console.error(`SHIM_BACKEND must be docker or microvm, not ${kind}`);
  process.exit(1);
}

const log = (msg: string, fields?: Record<string, unknown>) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...fields }));

const server = createShim({
  apiKey: required("SHIM_API_KEY"),
  backend: await backendFromEnv(),
  store: await JsonFileStore.open(env.SHIM_STORE_PATH),
  readyTimeoutMs: env.SHIM_READY_TIMEOUT_MS ? Number(env.SHIM_READY_TIMEOUT_MS) : undefined,
  log,
});

const port = Number(env.PORT ?? 8080);
server.listen(port, () => log("listening", { port, backend: env.SHIM_BACKEND ?? "docker" }));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
