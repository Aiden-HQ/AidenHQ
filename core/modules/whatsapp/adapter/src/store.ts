// The adapter's session store, /data/whatsapp.sqlite (WAL), beside whatsmeow's own (/data/wa/session.db). WhatsApp keeps no server-side
// history, so this copy of the chats, messages and contacts the linked device has seen is what the read tools and the send checks use
// (the last 30 days at link time, then everything live), and `updates` is the queue the module's source reads (created by `updateFeed`). The effect ledger (@aidenhq/core-sdk/adapter) is its own file.
import { UPDATES_TABLE } from "@aidenhq/core-sdk/adapter";
import { DatabaseSync } from "node:sqlite";

/** The agent's own sends, kept in the session store so an echo after a restart is still the agent's. */
export type AgentSends = {
  /** Before wa is called, under the id the send was given. */
  begin(chat: string, id: string): void;
  /** The echo (or the stored copy) is queued: the row is consumed, and whether it was the agent's. */
  take(chat: string, id: string): boolean;
  /** The send provably did nothing. */
  drop(chat: string, id: string): void;
};

export type Store = {
  db: DatabaseSync;
  sends: AgentSends;
  /** Runs `fn` in one transaction: all of it commits, or none. */
  tx<T>(fn: () => T): T;
  getKv(k: string): string | undefined;
  setKv(k: string, v: string): void;
};

/** Everything per account: another account linking next inherits none of it. */
export const ACCOUNT_TABLES = ["kv", "alias", "message", "chat", "contact", "updates", "agent_send", "chat_key", "owner_line"] as const;

let savepoints = 0;

export function openStore(path: string): Store {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);

    -- WhatsApp addresses one person by phone-number JID or by LID: lid -> phone, both without a device part
    CREATE TABLE IF NOT EXISTS alias (lid TEXT PRIMARY KEY, phone TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS alias_phone ON alias (phone);

    -- what the tools read: a message's current text, its reply chain's root, edit and tombstone (chat is canonical)
    CREATE TABLE IF NOT EXISTS message (
      chat TEXT NOT NULL, id TEXT NOT NULL, sender TEXT, from_me INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL,
      text TEXT, quoted_id TEXT, media_kind TEXT, edited_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chat, id));
    CREATE INDEX IF NOT EXISTS message_chat_ts ON message (chat, ts);

    CREATE TABLE IF NOT EXISTS chat (
      jid TEXT PRIMARY KEY, name TEXT, kind TEXT NOT NULL, muted_until INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0, member_count INTEGER);
    CREATE TABLE IF NOT EXISTS contact (jid TEXT PRIMARY KEY, name TEXT, push_name TEXT);

    -- the agent's own sends: written before wa is called, consumed when the message is queued
    CREATE TABLE IF NOT EXISTS agent_send (chat TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (chat, id));
    -- a chat's identity in the warehouse and in event ids: the address it was first seen under, kept when a LID is later paired with a phone number
    CREATE TABLE IF NOT EXISTS chat_key (jid TEXT PRIMARY KEY, key TEXT NOT NULL, pinned INTEGER NOT NULL);
    -- what the owner wrote in their Aiden group, as queued (a replay reads it from here)
    CREATE TABLE IF NOT EXISTS owner_line (id TEXT PRIMARY KEY, body TEXT NOT NULL);
  `);
  // The normalized update a stored message was queued as, so a later replay carries its original routing and provenance (additive: an older file is upgraded in place).
  if (!(db.prepare("PRAGMA table_info(message)").all() as { name: string }[]).some((c) => c.name === "update_body")) db.exec("ALTER TABLE message ADD COLUMN update_body TEXT"); // as: the pragma's columns
  const sendQ = {
    begin: db.prepare("INSERT OR IGNORE INTO agent_send (chat, id) VALUES (?, ?)"),
    take: db.prepare("DELETE FROM agent_send WHERE chat = ? AND id = ?"),
  };
  const sends: AgentSends = {
    begin: (chat, id) => void sendQ.begin.run(chat, id),
    take: (chat, id) => Number(sendQ.take.run(chat, id).changes) > 0,
    drop: (chat, id) => void sendQ.take.run(chat, id),
  };
  db.exec(UPDATES_TABLE);
  const get = db.prepare("SELECT v FROM kv WHERE k = ?");
  const set = db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v");
  return {
    db,
    sends,
    tx(fn) {
      // Nested calls are savepoints: an inner throw the caller catches undoes only the inner part.
      const sp = db.isTransaction ? `sp${++savepoints}` : undefined;
      db.exec(sp ? `SAVEPOINT ${sp}` : "BEGIN IMMEDIATE");
      try {
        const r = fn();
        db.exec(sp ? `RELEASE ${sp}` : "COMMIT");
        return r;
      } catch (err) {
        if (db.isTransaction) db.exec(sp ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : "ROLLBACK");
        throw err;
      }
    },
    getKv: (k) => (get.get(k) as { v: string } | undefined)?.v, // as: the row is the table above
    setKv: (k, v) => void set.run(k, v),
  };
}
