// The adapter's session store, /data/whatsapp.sqlite (WAL), beside whatsmeow's own (/data/wa/session.db). WhatsApp keeps no server-side
// history, so this copy of the chats, messages and contacts the linked device has seen is what the read tools and the send checks use
// (the last 30 days at link time, then everything live), and `updates` is the queue the module's source reads (created by `updateFeed`). The effect ledger (@aidenhq/core-sdk/adapter) is its own file.
import { UPDATES_TABLE } from "@aidenhq/core-sdk/adapter";
import { DatabaseSync } from "node:sqlite";

export type Store = {
  db: DatabaseSync;
  /** Runs `fn` in one transaction: all of it commits, or none. */
  tx<T>(fn: () => T): T;
  getKv(k: string): string | undefined;
  setKv(k: string, v: string): void;
};

/** Everything per account: another account linking next inherits none of it. */
export const ACCOUNT_TABLES = ["kv", "alias", "message", "chat", "contact", "updates"] as const;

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
  `);
  db.exec(UPDATES_TABLE);
  const get = db.prepare("SELECT v FROM kv WHERE k = ?");
  const set = db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v");
  return {
    db,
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
