// remote-mcp: one `upstream` connection's container (compile generates it from module.yaml; one per connection, each with its
// own keys and its own sign-in state at /state).
import pino from "pino";
import { kernelJwks, verifyCaller } from "./aidenhq-sdk/caller.js";
import { readConfig } from "./config.js";
import { createRemote } from "./server.js";

const cfg = readConfig(process.env);
const log = pino({ level: process.env.LOG_LEVEL ?? "info", base: { svc: `${cfg.name.toLowerCase()}-mcp` }, redact: ["authorization", "*.authorization", "token", "*.token", "code"] });
const jwks = kernelJwks();
const http = createRemote(cfg, log, (req) => verifyCaller(req, jwks, process.env.AIDENHQ_MODULE ?? ""));
http.listen(Number(process.env.PORT ?? 8080), "0.0.0.0", () => log.info({ configured: Boolean(cfg.upstream), auth: cfg.auth === "oauth" ? "oauth" : "header" }, "remote-mcp listening"));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => http.close(() => process.exit(0)));
