import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import type { Config } from "../config/index.ts";

export type Tx = pg.PoolClient;
export type Listener = { notify(payload: string): void; reconnected(): void };
export type Store = {
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  // Shared with the engine and Better Auth; never used for LISTEN, so a listener never pins a pooled connection.
  pool: pg.Pool;
  listen(channel: string, h: Listener): Promise<{ close(): Promise<void> }>;
  close(): Promise<void>;
};

// "owner" keeps the login role (migrations, harness DDL); "app" is the kernel's non-bypass role for everything else.
export function openStore(cfg: Config, o: { role: "app" | "owner" } = { role: "app" }): Store {
  const conn = connection(cfg, o.role);
  const pool = new pg.Pool(conn);
  pool.on("error", (err) => console.error("store: idle connection failed", err.message));
  const listeners = new Set<Promise<{ close(): Promise<void> }>>();
  return {
    pool,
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
    async listen(channel, h) {
      const opened = listenOn(conn, channel, h, () => listeners.delete(opened));
      listeners.add(opened);
      return opened.catch((err: unknown) => {
        listeners.delete(opened);
        throw err;
      });
    },
    // A listener still connecting is awaited and closed too, so none outlives the store.
    async close() {
      await Promise.all([...listeners].map((l) => l.then((x) => x.close(), () => undefined)));
      await pool.end();
    },
  };
}

// The role is a startup option, not a later SET ROLE, so a connection that cannot take it fails instead of running as
// the login role. pg lets a URL's own `options` replace the config's, so the URL's are folded in with the role last.
function connection(cfg: Config, role: "app" | "owner"): pg.ClientConfig {
  if (role === "owner") return { connectionString: cfg.databaseUrl };
  const url = new URL(cfg.databaseUrl);
  const own = url.searchParams.get("options");
  url.searchParams.delete("options");
  return { connectionString: url.toString(), options: [own, "-c role=aidenhq_app"].filter(Boolean).join(" ") };
}

async function listenOn(conn: pg.ClientConfig, channel: string, h: Listener, closed: () => void): Promise<{ close(): Promise<void> }> {
  let client: pg.Client | undefined;
  let stopped = false;
  let backoff = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connect = async () => {
    const c = new pg.Client(conn);
    client = c;
    let ready = false;
    c.on("notification", (n) => { if (!stopped && n.channel === channel) h.notify(n.payload ?? ""); });
    // Loss counts only once listening: a failed setup is retried by its caller, never twice.
    c.on("error", () => { if (ready) lost(c); });
    c.on("end", () => { if (ready) lost(c); });
    try {
      await c.connect();
      await c.query(`listen ${pg.escapeIdentifier(channel)}`);
    } catch (err) {
      void c.end().catch(() => undefined);
      throw err;
    }
    ready = true;
    backoff = 1000;
  };
  const lost = (c: pg.Client) => {
    if (stopped || client !== c) return;
    client = undefined;
    void c.end().catch(() => undefined);
    const retry = () => {
      timer = setTimeout(() => {
        if (stopped) return;
        connect().then(
          () => { if (!stopped) h.reconnected(); },
          () => { backoff = Math.min(backoff * 2, 30_000); retry(); },
        );
      }, backoff);
    };
    retry();
  };
  await connect();
  return {
    async close() {
      stopped = true;
      clearTimeout(timer);
      closed();
      await client?.end().catch(() => undefined);
    },
  };
}

// A pool that logs in as `user` on DATABASE_URL's host, database and TLS settings, and refuses to start as anyone else.
// A `user`, `password` or `options` URL parameter that could override the login is removed. For the per-schema module
// and source logins, which hold no other role.
export async function loginPool(databaseUrl: string, user: string, password: string, max: number): Promise<pg.Pool> {
  const url = new URL(databaseUrl);
  url.username = user;
  url.password = password;
  for (const k of ["user", "password", "options"]) url.searchParams.delete(k);
  const pool = new pg.Pool({ connectionString: url.toString(), max });
  pool.on("error", (err) => console.error(`store: ${user} database connection failed`, err.message));
  const who = await pool.query("select current_user as u");
  if (who.rows[0]?.u !== user) {
    await pool.end();
    throw new Error(`the database login came up as ${String(who.rows[0]?.u)}, not ${user}`);
  }
  return pool;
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
