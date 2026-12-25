// telegram-adapter: the owner's own Telegram account, the only TDLib client of it, as a foreign-runtime adapter of the kernel. It serves
// the read tools, the QR sign-in tools and the writes over MCP (/mcp) behind the kernel's bearer; a write runs only with the kernel's
// signed authorization (@aidenhq/core-sdk/adapter). It holds no kernel credential. Not configured or signed in, it idles.
// Secrets arrive as files under SECRETS_DIR (read-only mounts), never as environment.
import { join } from "node:path";
import { sendPacer, updateFeed } from "@aidenhq/core-sdk/adapter";
import { adapterBearer, adapterLog as log, dataDir as dataDirOf, guardFor, secret, serveAdapter } from "@aidenhq/core-sdk/adapter-serve";
import { createAuth } from "./auth.js";
import { excludedChats } from "./filter.js";
import { historyPage } from "./history.js";
import { createIngest } from "./ingest.js";
import { confirmations, sender } from "./send.js";
import { buildServer } from "./server.js";
import { openStore } from "./store.js";
import { openTd } from "./td.js";

// tdl's request tracing (DEBUG=tdl*) would print the two-step password; the namespace is read when tdl loads, so clear it first.
delete process.env.DEBUG;

const bearer = adapterBearer("telegram-live");
const dataDir = dataDirOf();
const excluded = excludedChats(process.env.TELEGRAM_EXCLUDE_CHATS);

const guard = guardFor("telegram_account", () => {
  // The account a write was approved for, as the adapter knows it: a write approved for another is refused. Only while signed in: a revoked session names no account.
  const me = auth.status().state === "ok" ? auth.me() : undefined;
  return me ? `telegram:${me.user_id}` : undefined;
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
const send = sender({
  td: auth.td, me: auth.me, excluded, confirmations: done, pacer, sends: store.sends, drafts: { get: (c) => store.getKv(`draft:${c}`) || undefined, set: (c, t) => store.setKv(`draft:${c}`, t) },
  // The delete reached Telegram: a purge failure leaves the stored text behind, but must not turn a delivered delete into an unknown one.
  onChatDeleted: async (chatId, chat) => {
    try {
      await ingest?.purged(chatId, chat);
    } catch (err) {
      log.warn({ chat: chatId, err: String(err).slice(0, 300) }, "deleted chat not purged from the source");
    }
  },
});

// TDLib flushes its database on close: serveAdapter waits for authorizationStateClosed, but never past compose's stop timeout.
serveAdapter({
  name: "telegram-adapter",
  bearer,
  close: () => auth.close(),
  build: () => buildServer({ auth, guard, send, feed, sends: store.sends, history: async (args) => {
    const td = auth.td();
    if (!td || !ingest) throw new Error("Telegram isn't connected: pair it from its setup page");
    return historyPage({ td, ingest, excluded, args });
  } }),
});
