// The adapter's one small key-value file, /data/telegram.sqlite: only the revoked-session flag. TDLib keeps its own state in /data/tdlib,
// and the effect ledger (@aidenhq/core-sdk/adapter) is its own file.
import { DatabaseSync } from "node:sqlite";

export type Store = { getKv(key: string): string; setKv(key: string, value: string): void };

export function openStore(path: string): Store {
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal; create table if not exists kv (k text primary key, v text not null)");
  const get = db.prepare("select v from kv where k = ?");
  const set = db.prepare("insert into kv (k, v) values (?, ?) on conflict (k) do update set v = excluded.v");
  return {
    getKv: (k) => (get.get(k) as { v: string } | undefined)?.v ?? "", // as: the row is the table above
    setKv: (k, v) => void set.run(k, v),
  };
}
