// The shared connector: every connection the kernel lists, at /c/<name>/... on one port.
import pino from "pino";
import { kernelJwks, verifyCaller } from "@aidenhq/sdk/caller";
import { createStore, readFile } from "./config.js";
import { createPolicy } from "./policy.js";
import { createConnector } from "./server.js";

const need = (k: string) => process.env[k] || (() => { throw new Error(`${k} is not set`); })();
const log = pino({ level: process.env.LOG_LEVEL ?? "info", base: { svc: "connector" }, redact: ["authorization", "*.authorization", "token", "*.token", "code"] });
const kernelUrl = need("AIDENHQ_KERNEL_URL");
const jwks = kernelJwks();
const http = createConnector({
  store: createStore({ kernelUrl, tokenFile: need("CONNECTIONS_TOKEN_FILE"), log }),
  policy: createPolicy({ kernelUrl }),
  log,
  stateDir: process.env.STATE_DIR ?? "/state",
  serviceKey: readFile(need("MCP_SERVICE_TOKEN_FILE")),
  authKey: readFile(need("MCP_AUTH_TOKEN_FILE")),
  caller: (req, aud) => verifyCaller(req, jwks, aud),
});
http.listen(Number(process.env.PORT ?? 8080), "0.0.0.0", () => log.info("connector listening"));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => http.close(() => process.exit(0)));
