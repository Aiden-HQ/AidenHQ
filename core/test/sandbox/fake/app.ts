// A fake app for the launcher's app kind. Each boot appends to /data/boots (when the app is stateful) and logs one line;
// CRASH_ONCE exits the first boot; PROBE=host:port,.. logs which it can connect to. It serves /health on PORT, 200 only
// while its app token is readable.
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";

const boots = existsSync("/data") ? (appendFileSync("/data/boots", "x"), readFileSync("/data/boots", "utf8").length) : 0;
const secrets = readdirSync("/run/secrets").sort();
console.log(`app up boot=${boots} secrets=${secrets.join(",")} key=${readFileSync("/run/secrets/API_KEY", "utf8")} greeting=${process.env.GREETING ?? ""}`);
if (process.env.CRASH_ONCE && boots === 1) process.exit(1);

const tryConnect = (target: string) =>
  new Promise<boolean>((resolve) => {
    const [host = "", port = ""] = target.split(":");
    const s = connect({ host, port: Number(port), timeout: 3000 });
    s.on("connect", () => (s.destroy(), resolve(true)));
    s.on("timeout", () => (s.destroy(), resolve(false)));
    s.on("error", () => resolve(false));
  });
if (process.env.PROBE) {
  // PROBE_RETRY: a peer that may still be starting is tried again, for a while. The targets are probed at once: a refused one
  // costs its whole timeout.
  const probe = async (t: string) => {
    for (let i = 0; i < (process.env.PROBE_RETRY ? 20 : 1); i++) {
      if (i) await new Promise((r) => setTimeout(r, 500));
      if (await tryConnect(t)) return true;
    }
    return false;
  };
  const targets = process.env.PROBE.split(",");
  const found = Object.fromEntries(await Promise.all(targets.map(async (t) => [t, await probe(t)] as const)));
  console.log(`connect ${JSON.stringify(found)}`);
}

// /echo answers what it was sent (the launcher's request route); /big a body over the launcher's cap.
createServer((req, res) => {
  if (req.url === "/big") return void res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(60_000));
  if (req.url?.startsWith("/echo")) {
    let body = "";
    req.on("data", (c) => (body += String(c)));
    req.on("end", () => void res.writeHead(201, { "content-type": "application/json", "set-cookie": ["a=1", "b=2"] }).end(JSON.stringify({ method: req.method, url: req.url, identity: req.headers["x-aidenhq-identity"] ?? null, body })));
    return;
  }
  res.writeHead(req.url === "/health" && existsSync("/run/secrets/AIDENHQ_APP_TOKEN") ? 200 : 404).end("ok");
}).listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
