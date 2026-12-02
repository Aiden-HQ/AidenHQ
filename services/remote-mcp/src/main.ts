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
// The service key is read once, here, then taken out of the environment: the SDK's OAuth state would otherwise persist through
// the kernel's /v1/state/<basename> route, which resolves the connector's key to one served connection's module and writes every
// connection's client.json and token.json to that module's root. Without a key there, the SDK writes each connection's files
// into its own /state/<name> folder (durable on the instance volume), which is the folder the connector reads back.
const serviceKeyFile = need("MCP_SERVICE_TOKEN_FILE");
for (const k of ["MCP_SERVICE_TOKEN_FILE", "MCP_TOKEN_FILE"]) delete process.env[k];
const http = createConnector({
  store: createStore({ kernelUrl, tokenFile: need("CONNECTIONS_TOKEN_FILE"), log }),
  policy: createPolicy({ kernelUrl }),
  log,
  stateDir: process.env.STATE_DIR ?? "/state",
  serviceKey: readFile(serviceKeyFile),
  authKey: readFile(need("MCP_AUTH_TOKEN_FILE")),
  caller: (req, aud) => verifyCaller(req, jwks, aud),
});
http.listen(Number(process.env.PORT ?? 8080), "0.0.0.0", () => log.info("connector listening"));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => http.close(() => process.exit(0)));
