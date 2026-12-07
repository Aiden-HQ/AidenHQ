// whatsapp-adapter: the owner's own WhatsApp account as a linked device, its only client (the Go child `wa`), as a foreign-runtime adapter of
// the kernel. It serves the read tools, the pairing tools and the writes over MCP (/mcp) behind the kernel's bearer; a write runs only
// with the kernel's signed authorization (@aidenhq/core-sdk/adapter). It holds no kernel credential. Not linked, it idles; a dead `wa`
// exits the process and the container restarts. Secrets arrive as files under SECRETS_DIR (read-only mounts), never as environment.
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { adapterGuard, bearerOk, effectLedger, sendPacer, updateFeed } from "@aidenhq/core-sdk/adapter";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createAuth, sessionExists, type Log } from "./auth.js";
import { createEvents } from "./events.js";
import { aliases, exclusions, stripDevice } from "./filter.js";
import { sender } from "./send.js";
import { buildServer } from "./server.js";
import { openStore } from "./store.js";
import { openWa } from "./wa.js";

const line = (level: string) => (f: object, msg?: string) => process.stdout.write(`${JSON.stringify({ level, time: new Date().toISOString(), ...f, msg })}\n`);
const log: Log = { info: line("info"), warn: line("warn"), error: line("error") };

const must = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const dataDir = process.env.DATA_DIR ?? "/data";
const secretsDir = process.env.SECRETS_DIR ?? "/run/secrets";
const secret = (name: string): string => {
  try {
    return readFileSync(join(secretsDir, name), "utf8").trim();
  } catch {
    return "";
  }
};

// The kernel's bearer for this adapter is the vault's `adapter_<service>_key`, the service the manifest's `transport` names.
const bearerFile = `adapter_${process.env.SERVICE ?? "whatsapp-live"}_key`;
const bearer = secret(bearerFile);
if (!bearer) throw new Error(`${join(secretsDir, bearerFile)} is missing: the kernel's bearer for this adapter`);
const guard = adapterGuard({
  workspace: must("WORKSPACE"),
  connection: process.env.CONNECTION ?? "whatsapp_account",
  publicKey: secret("send_auth_key.pub"),
  ledger: effectLedger(join(dataDir, "effects.sqlite")),
  // The account a write was approved for, as the adapter knows it: a write approved for another is refused.
  account: () => {
    // Only while the link can send: a halted or logged-out session names no account.
    const me = auth.status().state === "ok" ? auth.me() : undefined;
    return me ? `whatsapp:${stripDevice(me.jid)}` : undefined;
  },
});

mkdirSync(join(dataDir, "wa"), { recursive: true });
const store = openStore(join(dataDir, "whatsapp.sqlite"));
const names = aliases(store);
const excluded = exclusions((process.env.WHATSAPP_EXCLUDE_CHATS ?? "").split(",").map((s) => s.trim()).filter((s) => /^[0-9]{5,20}(-[0-9]{5,20})?(@(s\.whatsapp\.net|lid|g\.us))?$/.test(s)), names.canon);

const auth = createAuth({
  open: () =>
    openWa({
      bin: process.env.WA_BIN ?? "/usr/local/bin/wa",
      dataDir: join(dataDir, "wa"),
      onFatal: (why) => {
        log.error({ why }, "wa is gone; exiting for a restart");
        process.exit(1);
      },
    }),
  hasSession: () => sessionExists(dataDir),
  // Each wa event commits to the session store before wa.ts acks it to WhatsApp.
  dispatch: async (e) => void handle(e),
  store,
  dataDir,
  log,
});
const feed = updateFeed(store.db);
const agentSends = new Set<string>();
const handle = createEvents({ store, feed, agentSends, aliases: names, excluded, me: auth.me, wa: auth.wa, log });
void auth.resume();
// An account's actions keep a pace (30 an hour, one per chat per 10 s): a chat service limits an account that sends too fast.
const pacer = sendPacer(join(dataDir, "pacing.sqlite"), { capPerHour: 30, gapMs: 10_000 });
const send = sender({ agentSends, onSent: handle.sent, wa: auth.wa, store, aliases: names, excluded, me: auth.me, pacer });

const http = createServer(async (req, res) => {
  if (req.url === "/healthz") return void res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'); // liveness only: link state is behind the bearer (whatsapp_owner)
  if (!bearerOk(req.headers.authorization, bearer)) return void res.writeHead(401).end();
  if (req.url !== "/mcp") return void res.writeHead(404).end();
  const server = buildServer({ auth, guard, send, store, aliases: names, excluded, feed });
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    log.error({ err: (err instanceof Error ? err.message : String(err)).slice(0, 200) }, "request failed");
    if (!res.headersSent) res.writeHead(500).end();
  }
});
http.listen(Number(process.env.PORT ?? 8090), "0.0.0.0", () => log.info({}, "whatsapp-adapter listening"));
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    http.close();
    // wa disconnects cleanly on SIGTERM: wait for it, but never past compose's stop timeout.
    void Promise.race([auth.close(), new Promise((r) => setTimeout(r, 8_000))]).finally(() => process.exit(0));
  });
