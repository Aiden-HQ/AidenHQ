// One SQLite file, /data/whatsapp-live.sqlite (WAL), beside whatsmeow's own session store (/data/wa/session.db).
// WhatsApp keeps no server-side history, so this store is also what the agent tools read.
import Database from "better-sqlite3";

export interface Store {
  db: Database.Database;
  /** One better-sqlite3 transaction. */
  tx<T>(fn: () => T): T;
  getKv(k: string): string | undefined;
  setKv(k: string, v: string): void;
}

/** Everything per account: another account signing in next inherits none of it (kv keeps only what survives: nothing). */
export const ACCOUNT_TABLES = ["kv", "alias", "ingested", "message", "chat", "contact", "outbox", "agent_sent", "writes", "send_log", "summoned_chats", "card_msg", "msg_thread"] as const;

export function openStore(path: string): Store {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);

    -- WhatsApp addresses one person by phone-number JID or by LID: lid -> phone, both without a device part
    CREATE TABLE IF NOT EXISTS alias (lid TEXT PRIMARY KEY, phone TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS alias_phone ON alias (phone);

    -- the exactly-once guard (canonical chat, message id); outgoing feeds replies_to_me
    CREATE TABLE IF NOT EXISTS ingested (
      chat TEXT NOT NULL, id TEXT NOT NULL, outgoing INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (chat, id));

    -- what the tools read: a message's current text, its reply chain's root, edit and tombstone
    CREATE TABLE IF NOT EXISTS message (
      chat TEXT NOT NULL, id TEXT NOT NULL, sender TEXT, from_me INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL,
      text TEXT, quoted_id TEXT, root_id TEXT, media_kind TEXT, edited_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chat, id));
    CREATE INDEX IF NOT EXISTS message_chat_ts ON message (chat, ts);

    CREATE TABLE IF NOT EXISTS chat (
      jid TEXT PRIMARY KEY, name TEXT, kind TEXT NOT NULL, muted_until INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0, member_count INTEGER);
    CREATE TABLE IF NOT EXISTS contact (jid TEXT PRIMARY KEY, name TEXT, push_name TEXT);

    -- a row is deleted when its drain lands
    CREATE TABLE IF NOT EXISTS outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      target TEXT NOT NULL CHECK (target IN ('warehouse', 'kernel', 'owner')),
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      dead INTEGER NOT NULL DEFAULT 0); -- dead: a row its sink rejected for good; kept for inspection, never retried
    CREATE INDEX IF NOT EXISTS outbox_target_seq ON outbox (target, seq);

    -- ids allocated here before any send, so an echo is always recognised (chat is canonical)
    CREATE TABLE IF NOT EXISTS agent_sent (chat TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (chat, id));

    -- the executor alone writes this; body is the text being sent (a crash-recovery match)
    CREATE TABLE IF NOT EXISTS writes (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state IN ('sending', 'done', 'failed', 'unknown')),
      chat TEXT, message_id TEXT, text TEXT, at INTEGER NOT NULL, body TEXT);

    -- chats a summons touched: their messages reach the kernel even when muted, until \`until\` (epoch ms)
    CREATE TABLE IF NOT EXISTS summoned_chats (chat TEXT PRIMARY KEY, until INTEGER NOT NULL);

    -- the send rate cap
    CREATE TABLE IF NOT EXISTS send_log (at INTEGER NOT NULL, chat TEXT NOT NULL);

    -- the Aiden chat: a card or question message we posted -> what a quoted reply to it means
    CREATE TABLE IF NOT EXISTS card_msg (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    -- a message we posted about a task -> that task, so a quoted reply continues its chat
    CREATE TABLE IF NOT EXISTS msg_thread (id TEXT PRIMARY KEY, issue_id TEXT NOT NULL);
  `);

  const kvGet = db.prepare(`SELECT v FROM kv WHERE k = ?`);
  const kvSet = db.prepare(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`);
  return {
    db,
    tx: <T>(fn: () => T): T => db.transaction(fn)(),
    getKv: (k) => (kvGet.get(k) as { v: string } | undefined)?.v,
    setKv: (k, v) => void kvSet.run(k, v),
  };
}
