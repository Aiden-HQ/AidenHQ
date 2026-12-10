// telegram-adapter: the owner's own Telegram account, the only TDLib client of it, as a foreign-runtime adapter of the kernel. It serves
// the read tools, the QR sign-in tools and the writes over MCP (/mcp) behind the kernel's bearer; a write runs only with the kernel's
// signed authorization (@aidenhq/core-sdk/adapter). It holds no kernel credential. Not configured or signed in, it idles.
// Secrets arrive as files under SECRETS_DIR (read-only mounts), never as environment.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { adapterGuard, bearerOk, effectLedger, sendPacer, updateFeed } from "@aidenhq/core-sdk/adapter";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createAuth, type Log } from "./auth.js";
import { excludedChats } from "./filter.js";
import { historyPage } from "./history.js";
import { createIngest } from "./ingest.js";
import { confirmations, sender } from "./send.js";
import { buildServer } from "./server.js";
import { openStore } from "./store.js";
import { openTd } from "./td.js";

// tdl's request tracing (DEBUG=tdl*) would print the two-step password; the namespace is read when tdl loads, so clear it first.
delete process.env.DEBUG;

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
const excluded = excludedChats(process.env.TELEGRAM_EXCLUDE_CHATS);

// The kernel's bearer for this adapter is the vault's `adapter_<service>_key`, the service the manifest's `transport` names.
const bearerFile = `adapter_${process.env.SERVICE ?? "telegram-live"}_key`;
const bearer = secret(bearerFile);
if (!bearer) throw new Error(`${join(secretsDir, bearerFile)} is missing: the kernel's bearer for this adapter`);
const guard = adapterGuard({
  workspace: must("WORKSPACE"),
  connection: process.env.CONNECTION ?? "telegram_account",
  publicKey: secret("send_auth_key.pub"),
  ledger: effectLedger(join(dataDir, "effects.sqlite")),
  // The account a write was approved for, as the adapter knows it: a write approved for another is refused.
  account: () => {
    // Only while signed in: a revoked session names no account.
    const me = auth.status().state === "ok" ? auth.me() : undefined;
    return me ? `telegram:${me.user_id}` : undefined;
  },
});

// Read on each call: the owner pastes api_id and api_hash while the service runs.
const credentials = () => {
  const apiId = Number(secret("telegram_api_id"));
  const apiHash = secret("telegram_api_hash");
  const key = secret("telegram_tdlib_key");
  return Number.isInteger(apiId) && apiId > 0 && apiHash && key ? { apiId, apiHash, key } : undefined;
};
const store = openStore(join(dataDir, "telegram.sqlite"));
const done = confirmations();
const auth = createAuth({
  configured: () => credentials() !== undefined,
  open: () => {
    const c = credentials()!;
    return openTd({ apiId: c.apiId, apiHash: c.apiHash, key: c.key, dir: `${dataDir}/tdlib` });
  },
  store,
  dataDir,
  log,
});
const feed = updateFeed(store.db);
// One ingest per client: its caches hold that client's chats. TDLib has no message database here, so a gap marker owes what arrived while the adapter was down.
let ingest: ReturnType<typeof createIngest> | undefined;
auth.onReady((td) => {
  log.info({}, "signed in");
  td.onUpdate(done.handle);
  const mine = createIngest({ td, store, feed, me: auth.me, excluded, log });
  ingest = mine;
  td.onUpdate((u) => void mine.handle(u));
  mine.gap(); // TDLib keeps no message database here: what came in while this adapter was away is owed, and the source reads it back
});
if (!credentials()) log.info({}, "not configured: waiting for api_id and api_hash");
// Telegram limited the owner's account on 2026-12-06: the pace of an account's actions is kept (30 an hour, one per chat per 10 s).
const pacer = sendPacer(join(dataDir, "pacing.sqlite"), { capPerHour: 30, gapMs: 10_000 });
const send = sender({ td: auth.td, me: auth.me, excluded, confirmations: done, pacer, sends: store.sends, drafts: { get: (c) => store.getKv(`draft:${c}`) || undefined, set: (c, t) => store.setKv(`draft:${c}`, t) } });

const http = createServer(async (req, res) => {
  if (req.url === "/healthz") return void res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'); // liveness only: pairing state is behind the bearer (telegram_owner)
  if (!bearerOk(req.headers.authorization, bearer)) return void res.writeHead(401).end();
  if (req.url !== "/mcp") return void res.writeHead(404).end();
  const server = buildServer({ auth, guard, send, feed, sends: store.sends, history: async (args) => {
    const td = auth.td();
    if (!td || !ingest) throw new Error("Telegram isn't connected: pair it from its setup page");
    return historyPage({ td, ingest, excluded, args });
  } });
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
http.listen(Number(process.env.PORT ?? 8090), "0.0.0.0", () => log.info({}, "telegram-adapter listening"));
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    http.close();
    // TDLib flushes its database on close: wait for authorizationStateClosed, but never past compose's stop timeout.
    void Promise.race([auth.close(), new Promise((r) => setTimeout(r, 8_000))]).finally(() => process.exit(0));
  });
