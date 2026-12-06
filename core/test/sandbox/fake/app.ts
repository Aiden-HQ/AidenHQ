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
  const found: Record<string, boolean> = {};
  for (const t of process.env.PROBE.split(",")) found[t] = await tryConnect(t);
  console.log(`connect ${JSON.stringify(found)}`);
}

createServer((req, res) => res.writeHead(req.url === "/health" && existsSync("/run/secrets/AIDENHQ_APP_TOKEN") ? 200 : 404).end("ok")).listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
