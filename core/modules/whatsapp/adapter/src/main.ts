// whatsapp-adapter: the owner's own WhatsApp account as a linked device, its only client (the Go child `wa`), as a foreign-runtime adapter of
// the kernel. It serves the read tools, the pairing tools and the writes over MCP (/mcp) behind the kernel's bearer; a write runs only
// with the kernel's signed authorization (@aidenhq/core-sdk/adapter). It holds no kernel credential. Not linked, it idles; a dead `wa`
// exits the process and the container restarts. Secrets arrive as files under SECRETS_DIR (read-only mounts), never as environment.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sendPacer, updateFeed } from "@aidenhq/core-sdk/adapter";
import { adapterBearer, adapterLog as log, dataDir as dataDirOf, guardFor, serveAdapter } from "@aidenhq/core-sdk/adapter-serve";
import { createAuth, sessionExists } from "./auth.js";
import { createEvents } from "./events.js";
import { aliases, exclusionEntries, exclusions, stripDevice } from "./filter.js";
import { historyPage } from "./history.js";
import { sender } from "./send.js";
import { buildServer } from "./server.js";
import { openStore } from "./store.js";
import { openWa } from "./wa.js";

const bearer = adapterBearer("whatsapp-live");
const dataDir = dataDirOf();
const guard = guardFor("whatsapp_account", () => {
  // The account a write was approved for, as the adapter knows it: a write approved for another is refused. Only while the link can send: a halted or logged-out session names no account.
  const me = auth.status().state === "ok" ? auth.me() : undefined;
  return me ? `whatsapp:${stripDevice(me.jid)}` : undefined;
});

mkdirSync(join(dataDir, "wa"), { recursive: true });
const store = openStore(join(dataDir, "whatsapp.sqlite"));
const names = aliases(store);
const excluded = exclusions(exclusionEntries(process.env.WHATSAPP_EXCLUDE_CHATS), names.canon);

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
const handle = createEvents({ store, feed, aliases: names, excluded, me: auth.me, wa: auth.wa, log });
void auth.resume();
// An account's actions keep a pace (30 an hour, one per chat per 10 s): a chat service limits an account that sends too fast.
const pacer = sendPacer(join(dataDir, "pacing.sqlite"), { capPerHour: 30, gapMs: 10_000 });
const send = sender({ onSent: handle.sent, onEdited: handle.edited, onRevoked: handle.revoke, wa: auth.wa, store, aliases: names, excluded, me: auth.me, pacer });

// wa disconnects cleanly on SIGTERM: serveAdapter waits for it, but never past compose's stop timeout.
serveAdapter({
  name: "whatsapp-adapter",
  bearer,
  close: () => auth.close(),
  build: () => buildServer({ auth, guard, send, store, aliases: names, excluded, feed, history: (args) => historyPage({ store, revoked: handle.revoked, synced: handle.synced, args }) }),
});
