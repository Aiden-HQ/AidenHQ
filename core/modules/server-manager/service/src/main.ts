// The server-manager SSH service: one container holding only its own key files and pins in its data volume. It serves the fixed
// API of api.ts to the module's worker and nothing else; it holds no vault, no kernel token and no database.
import { createServer } from "node:http";
import { createApi } from "./api.ts";
import { KeyFiles } from "./keys.ts";

// Keys, pins and run records are the service user's alone, whatever umask it was started under.
process.umask(0o077);
const env = process.env;
const stateDir = env.SERVERS_STATE_DIR ?? "/data";
const log = (msg: string, f?: Record<string, unknown>) => console.log(new Date().toISOString(), msg, JSON.stringify(f ?? {}));
// settings.servers_machines is this container's environment, fixed at start: a saved change applies because the platform recreates the service with the new value.
const machines = () => env.SERVERS_MACHINES ?? "[]";
// Due times and quiet windows are the owner's wall clock: settings.servers_timezone, as the container was started with it.
const timeZone = () => env.SERVERS_TIMEZONE || "UTC";
const api = createApi({ machines, timeZone, keys: new KeyFiles(stateDir), transport: { config: { stateDir, ...(env.SERVERS_TMP_DIR ? { tmpDir: env.SERVERS_TMP_DIR } : {}) } }, stateDir, log });

// The biggest body is the owner's key map: room for the owner's whole key map (each key is at most 4 KiB).
const MAX_BODY = 512 * 1024;

createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) return void res.writeHead(413).end();
      chunks.push(c);
    }
    const r = await api(req.method ?? "GET", req.url ?? "/", Buffer.concat(chunks).toString("utf8"));
    res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
  } catch (e) {
    log("request failed", { err: e instanceof Error ? e.message.slice(0, 200) : "unknown" });
    if (!res.headersSent && res.writable) res.writeHead(500).end();
  }
}).listen(8103, "0.0.0.0", () => log("server-manager ssh listening", { port: 8103 }));
