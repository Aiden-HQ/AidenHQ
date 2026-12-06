import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import type { Config } from "../config/index.ts";

export type Tx = pg.PoolClient;
export type Store = {
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

export function openStore(cfg: Config): Store {
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl });
  pool.on("error", (err) => console.error("store: idle connection failed", err.message));
  return {
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const out = await fn(client);
        await client.query("commit");
        return out;
      } catch (err) {
        await client.query("rollback");
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

const MIGRATE_LOCK = 7_204_118_001;

// Forward-only: files `NNNN_name.sql` apply in order. One run holds one advisory lock and one transaction, so a second
// runner waits and then finds everything applied, and a failed file leaves nothing half-applied.
export async function migrate(store: Store, dir: URL): Promise<{ applied: string[] }> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  return store.tx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock($1)", [MIGRATE_LOCK]);
    await tx.query("create schema if not exists core_meta");
    await tx.query(
      "create table if not exists core_meta.migrations (id int primary key, name text not null, sha256 text not null, applied_at timestamptz not null default now())",
    );
    const rows = await tx.query<{ id: number; sha256: string }>("select id, sha256 from core_meta.migrations");
    const done = new Map(rows.rows.map((r) => [r.id, r.sha256]));
    const highest = Math.max(0, ...done.keys());
    const ids = new Set(files.map((f) => Number(f.slice(0, 4))));
    if (ids.size !== files.length) throw new Error("two migration files share a number");
    for (const id of done.keys()) if (!ids.has(id)) throw new Error(`applied migration ${String(id).padStart(4, "0")} has no file`);
    const pending: { id: number; name: string; sql: string; sha256: string }[] = [];
    for (const name of files) {
      const id = Number(name.slice(0, 4));
      const sql = await readFile(new URL(name, dir), "utf8");
      const sha256 = createHash("sha256").update(sql).digest("hex");
      const was = done.get(id);
      if (/^\s*(begin|commit|rollback)\s*;/im.test(sql)) throw new Error(`${name} controls its own transaction; the runner owns it`);
      if (was === undefined && id < highest) throw new Error(`${name} is older than the newest applied migration`);
      if (was !== undefined && was !== sha256) throw new Error(`${name} was edited after it was applied`);
      if (was === undefined) pending.push({ id, name, sql, sha256 });
    }
    for (const m of pending) {
      await tx.query(m.sql);
      await tx.query("insert into core_meta.migrations (id, name, sha256) values ($1, $2, $3)", [m.id, m.name, m.sha256]);
    }
    return { applied: pending.map((m) => m.name) };
  });
}
