// The adapter's one small SQLite file, /data/telegram.sqlite: the revoked-session flag and drafts (kv), the update queue the module's source
// reads (`updates`) and what ingest needs to know of the messages it has seen (`msg`). TDLib keeps its own state in /data/tdlib, and the
// effect ledger (@aidenhq/core-sdk/adapter) is its own file.
import { UPDATES_TABLE } from "@aidenhq/core-sdk/adapter";
import { DatabaseSync } from "node:sqlite";

export type Store = {
  db: DatabaseSync;
  /** Runs `fn` in one transaction: all of it commits, or none. */
  tx<T>(fn: () => T): T;
  getKv(key: string): string;
  setKv(key: string, value: string): void;
};

export function openStore(path: string): Store {
  const db = new DatabaseSync(path);
  db.exec(`
    pragma journal_mode = wal;
    ${UPDATES_TABLE};
    create table if not exists kv (k text primary key, v text not null);
    -- a message ingest has seen: its reply chain's root, and whether it is the owner's (a reply to it replies to the owner)
    create table if not exists msg (chat_id integer not null, message_id integer not null, root_id integer not null, outgoing integer not null, primary key (chat_id, message_id));
  `);
  const get = db.prepare("select v from kv where k = ?");
  const set = db.prepare("insert into kv (k, v) values (?, ?) on conflict (k) do update set v = excluded.v");
  return {
    db,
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
