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
export const ACCOUNT_TABLES = ["kv", "alias", "message", "chat", "contact", "updates", "agent_send", "chat_key", "owner_line", "pending_edit", "edit_seen"] as const;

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
    -- an edit that arrived before its message: queued once the message is, so the row it makes is never a partial one
    CREATE TABLE IF NOT EXISTS pending_edit (chat TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, text TEXT, PRIMARY KEY (chat, id));
    -- the edits already applied, by their own message id: a redelivery changes nothing, even in the same second as a later edit
    CREATE TABLE IF NOT EXISTS edit_seen (id TEXT PRIMARY KEY);
  `);
  // The normalized update a stored message was queued as, so a later replay carries its original routing and provenance (additive: an older file is upgraded in place).
  const have = (db.prepare("PRAGMA table_info(message)").all() as { name: string }[]).map((c) => c.name); // as: the pragma's columns
  for (const col of ["update_body", "key"]) if (!have.includes(col)) db.exec(`ALTER TABLE message ADD COLUMN ${col} TEXT`);
  // A stored message keeps the routing key it was queued under (a later merge of two chat pins must not move its edits and reactions).
  db.exec("UPDATE message SET key = json_extract(update_body, '$.chat.key') WHERE key IS NULL AND update_body IS NOT NULL AND json_valid(update_body)");
  const sendQ = {
    begin: db.prepare("INSERT OR IGNORE INTO agent_send (chat, id) VALUES (?, ?)"),
    take: db.prepare("DELETE FROM agent_send WHERE id = ?"),
  };
  const sends: AgentSends = {
    begin: (chat, id) => void sendQ.begin.run(chat, id),
    // By the message id alone: the id was allocated for this send, and the chat under which the echo arrives may be another address of the same chat (a LID, then its phone number).
    take: (_chat, id) => Number(sendQ.take.run(id).changes) > 0,
    drop: (_chat, id) => void sendQ.take.run(id),
  };
  db.exec(UPDATES_TABLE);
  // Updates queued by an earlier adapter that the source would now reject (a chat without its key, an edit without a revision): completed, so nothing unread is lost in the upgrade.
  for (const r of db.prepare("SELECT seq, body FROM updates").all() as { seq: number; body: string }[]) { // as: the queue's own columns
    // A corrupt body is left for the feed, which reports it as an invalid item and moves past it.
    const b = (() => { try { return JSON.parse(r.body) as { kind?: string; revision?: string; chat?: { key?: string; jid: string } }; } catch { return {}; } })(); // as: a queued update, any version
    const chat = b.chat && typeof b.chat === "object" ? b.chat : undefined;
    if (!(chat && chat.key === undefined) && !(b.kind === "edit" && b.revision === undefined)) continue;
    if (chat && chat.key === undefined) chat.key = chat.jid;
    if (b.kind === "edit" && b.revision === undefined) b.revision = `queued-${r.seq}`;
    db.prepare("UPDATE updates SET body = ? WHERE seq = ?").run(JSON.stringify(b), r.seq);
  }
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
