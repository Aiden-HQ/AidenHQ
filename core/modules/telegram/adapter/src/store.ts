// The adapter's one small SQLite file, /data/telegram.sqlite: the revoked-session flag and drafts (kv), the update queue the module's source
// reads (`updates`) and what ingest needs to know of the messages it has seen (`msg`). TDLib keeps its own state in /data/tdlib, and the
// effect ledger (@aidenhq/core-sdk/adapter) is its own file.
import { UPDATES_TABLE } from "@aidenhq/core-sdk/adapter";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** The agent's own sends, kept in the adapter's file so a restart does not forget which outgoing message is the agent's. */
export type AgentSends = {
  /** An intent row, before `sendMessage` is called: the effect key the kernel will settle it by. */
  begin(chat: number, effectKey: string, text: string): number;
  /** The temporary id `sendMessage` answered with. */
  sent(id: number, temp: number): void;
  /** A send the vendor provably refused: nothing to attribute. */
  failed(id: number): void;
  /** `updateMessageSendSucceeded`: the final id, kept until the message is queued. */
  final(chat: number, temp: number, finalId: number): void;
  /** How an outgoing message is attributed: the agent's (a matched final id), unresolved (an open intent in its chat) or the owner's. */
  attribute(chat: number, messageId: number): "agent" | "unresolved" | "owner";
  /** The message is queued: its row is no longer needed. */
  /** An open intent whose text equals the message's is closed too: the message is not attested as the owner's, but the intent stops marking the chat's later messages. */
  consume(chat: number, messageId: number, text: string | null): void;
  /** The kernel settled this effect key: an intent that never got a final id is closed. */
  settle(effectKey: string): void;
};

export type Store = {
  db: DatabaseSync;
  sends: AgentSends;
  /** Runs `fn` in one transaction: all of it commits, or none. */
  tx<T>(fn: () => T): T;
  getKv(key: string): string;
  setKv(key: string, value: string): void;
};

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

export function openStore(path: string): Store {
  const db = new DatabaseSync(path);
  db.exec(`
    pragma journal_mode = wal;
    ${UPDATES_TABLE};
    create table if not exists kv (k text primary key, v text not null);
    -- a message ingest has seen: its reply chain's root, and whether it is the owner's (a reply to it replies to the owner)
    create table if not exists msg (chat_id integer not null, message_id integer not null, root_id integer not null, outgoing integer not null, primary key (chat_id, message_id));
    -- the agent's own sends: intent before dispatch, the temporary id once sent, the final id once TDLib confirms
    create table if not exists agent_send (id integer primary key autoincrement, chat_id integer not null, effect_key text not null, text_hash text not null default '', temp_id integer, final_id integer);
    -- per-chat progress of a read-back: every message up to checkpoint_id was read from TDLib and queued; walk_from is a walk's position
    create table if not exists chat_state (chat_id integer primary key, checkpoint_id integer not null, checkpoint_date integer not null, walk_from integer not null default 0, fails integer not null default 0, next_at integer not null default 0);
  `);
  // Columns a message gains over time (additive: an older file is upgraded in place).
  const have = new Set((db.prepare("pragma table_info(msg)").all() as { name: string }[]).map((c) => c.name)); // as: the pragma's columns
  for (const [col, ddl] of [["date", "integer not null default 0"], ["edit_date", "integer not null default 0"], ["react_hash", "text not null default ''"], ["agent", "integer not null default 0"]] as const)
    if (!have.has(col)) db.exec(`alter table msg add column ${col} ${ddl}`);
  // Updates queued by an earlier adapter that the source would now reject (an edit had no edit time or revision): completed, so nothing unread is lost in the upgrade.
  for (const r of db.prepare("select seq, body from updates").all() as { seq: number; body: string }[]) { // as: the queue's own columns
    const b = JSON.parse(r.body) as Record<string, unknown>; // as: a queued update
    if (b.kind === "edit" && b.revision === undefined) db.prepare("update updates set body = ? where seq = ?").run(JSON.stringify({ ...b, edit_date: new Date().toISOString(), revision: `queued-${r.seq}` }), r.seq);
  }
  const get = db.prepare("select v from kv where k = ?");
  const set = db.prepare("insert into kv (k, v) values (?, ?) on conflict (k) do update set v = excluded.v");
  const q = {
    begin: db.prepare("insert into agent_send (chat_id, effect_key, text_hash) values (?, ?, ?)"),
    byText: db.prepare("delete from agent_send where id = (select min(id) from agent_send where chat_id = ? and final_id is null and text_hash = ?)"),
    sent: db.prepare("update agent_send set temp_id = ? where id = ?"),
    drop: db.prepare("delete from agent_send where id = ?"),
    final: db.prepare("update agent_send set final_id = ? where chat_id = ? and temp_id = ?"),
    isFinal: db.prepare("select 1 as x from agent_send where chat_id = ? and final_id = ?"),
    open: db.prepare("select 1 as x from agent_send where chat_id = ? and final_id is null"),
    consume: db.prepare("delete from agent_send where chat_id = ? and final_id = ?"),
    settle: db.prepare("delete from agent_send where effect_key = ? and final_id is null"),
  };
  const sends: AgentSends = {
    begin: (chat, key, text) => Number(q.begin.run(chat, key, hash(text)).lastInsertRowid),
    sent: (id, temp) => void q.sent.run(temp, id),
    failed: (id) => void q.drop.run(id),
    final: (chat, temp, finalId) => void q.final.run(finalId, chat, temp),
    attribute: (chat, id) => (q.isFinal.get(chat, id) ? "agent" : q.open.get(chat) ? "unresolved" : "owner"),
    consume: (chat, id, text) => {
      q.consume.run(chat, id);
      if (text !== null) q.byText.run(chat, hash(text));
    },
    settle: (key) => void q.settle.run(key),
  };
  return {
    db,
    sends,
    tx(fn) {
      db.exec("begin immediate");
      try {
        const r = fn();
        db.exec("commit");
        return r;
      } catch (err) {
        db.exec("rollback");
        throw err;
      }
    },
    getKv: (k) => (get.get(k) as { v: string } | undefined)?.v ?? "", // as: the row is the table above
    setKv: (k, v) => void set.run(k, v),
  };
}
