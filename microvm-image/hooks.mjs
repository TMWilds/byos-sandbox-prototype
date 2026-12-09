// Answers Lambda MicroVM lifecycle hooks on port 8082.
// /ready decides when the image build snapshots the running MicroVM. It asks the
// daemon for a stat of the home directory, not /healthz: a daemon running as root
// answers /healthz but refuses everything else, and that image must not pass.
import http from "node:http";

const PORT = Number(process.env.HOOK_PORT ?? 8082);
const DAEMON = process.env.DAEMON_URL ?? "http://127.0.0.1:8081";
const PREFIX = "/aws/lambda-microvms/runtime/v1/";

async function daemonServes() {
  try {
    const res = await fetch(`${DAEMON}/stat?path=/home/user`, { signal: AbortSignal.timeout(2000) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

http
  .createServer(async (req, res) => {
    req.resume();
    if (req.method !== "POST" || !req.url?.startsWith(PREFIX)) {
      res.writeHead(404).end();
      return;
    }
    const hook = req.url.slice(PREFIX.length);
    // Answer at once: Lambda retries a 503, and a request held open fails the build.
    const ok = hook === "ready" || hook === "resume" ? await daemonServes() : true;
    console.log(JSON.stringify({ hook, ok }));
    res.writeHead(ok ? 200 : 503).end();
  })
  .listen(PORT);
