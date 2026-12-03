// A module's own SQLite file on node:sqlite (no native driver): open it, run a transaction, keep string settings. A module keeps
// only its own tables. Node built-ins only.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Opens (and creates) the file in WAL mode with a 5 s busy timeout, set explicitly: node:sqlite waits 0 ms by default, so a second writer would fail at once with SQLITE_BUSY. */
export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  return db;
}

let savepoints = 0;
/**
 * Runs `fn` in a transaction and returns its result; a throw rolls back and rethrows. Nested calls are savepoints: an inner
 * throw the caller catches undoes only the inner part. The outermost takes the write lock up front (BEGIN IMMEDIATE), so the
 * busy timeout applies instead of a read lock failing to upgrade. `fn` must be synchronous.
 */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  const sp = db.isTransaction ? `sp${++savepoints}` : undefined;
  db.exec(sp ? `SAVEPOINT ${sp}` : "BEGIN IMMEDIATE");
  let out: T;
  try {
    out = fn();
    if (out instanceof Promise) throw new Error("tx takes a synchronous function");
  } catch (e) {
    // SQLite may already have rolled the whole transaction back (a full disk): then there is nothing left to undo.
    if (db.isTransaction) db.exec(sp ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : "ROLLBACK");
    throw e;
  }
  db.exec(sp ? `RELEASE ${sp}` : "COMMIT");
  return out;
}

/** String settings in a `kv (k TEXT PRIMARY KEY, v TEXT)` table, created when missing. */
export function kv(db: DatabaseSync, table = "kv") {
  if (!/^\w+$/.test(table)) throw new Error(`not a table name: ${table}`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (k TEXT PRIMARY KEY, v TEXT)`);
  const q = {
    get: db.prepare(`SELECT v FROM ${table} WHERE k = ?`),
    set: db.prepare(`INSERT OR REPLACE INTO ${table} (k, v) VALUES (?, ?)`),
    del: db.prepare(`DELETE FROM ${table} WHERE k = ?`),
    list: db.prepare(`SELECT k, v FROM ${table} WHERE substr(k, 1, length(?)) = ? ORDER BY k`),
  };
  return {
    get: (k: string): string | undefined => (q.get.get(k) as { v: string | null } | undefined)?.v ?? undefined,
    set: (k: string, v: string): void => void q.set.run(k, v),
    del: (k: string): void => void q.del.run(k),
    /** Every key starting with `prefix`, in key order. */
    list: (prefix = ""): [string, string][] => (q.list.all(prefix, prefix) as { k: string; v: string }[]).map((r) => [r.k, r.v]),
  };
}
export type Kv = ReturnType<typeof kv>;
