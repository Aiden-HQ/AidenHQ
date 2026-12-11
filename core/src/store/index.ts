import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import type { Config } from "../config/index.ts";
import { BASELINE_MIGRATION } from "../kinds/index.ts";

export { setBySql } from "./set-by.ts";
export { scopesEmpty, sourceEmpty, type RowsQuery } from "./source-probe.ts";
export type Tx = pg.PoolClient;
/** One lock for every change to a login's catalog rows (`grant connect on database`, `revoke create on schema public`, `alter role`):
 * they update one shared tuple (the database's, `public`'s), so two provisioners at once fail with "tuple concurrently updated".
 * Taken first in the transaction that makes them, held to its end. A table in `core`, not an advisory lock: app, module and
 * source logins hold no privilege there, so a session running SQL in its own schema cannot take it and stall every provisioner. */
export const lockCatalog = (q: { query(sql: string): Promise<unknown> }) => q.query("lock table core.catalog_lock in exclusive mode");
export type Listener = { notify(payload: string): void; reconnected(): void };
export type Store = {
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  // Shared with the engine and Better Auth; never used for LISTEN, so a listener never pins a pooled connection.
  pool: pg.Pool;
  listen(channel: string, h: Listener): Promise<{ close(): Promise<void> }>;
  close(): Promise<void>;
};

// "owner" keeps the login role (migrations, harness DDL); "app" is the kernel's non-bypass role for everything else.
const committed = new WeakMap<Tx, (() => void)[]>();
/** Runs `fn` once `tx` commits, never when it rolls back; at once for a client no `Store.tx` opened. */
export function afterCommit(tx: Tx, fn: () => void): void {
  const list = committed.get(tx);
  if (list) list.push(fn);
  else fn();
}

export function openStore(cfg: Config, o: { role: "app" | "owner" } = { role: "app" }): Store {
  const conn = connection(cfg, o.role);
  const pool = new pg.Pool(conn);
  pool.on("error", (err) => console.error("store: idle connection failed", err.message));
  const listeners = new Set<Promise<{ close(): Promise<void> }>>();
  return {
    pool,
    async tx(fn) {
      const client = await pool.connect();
      const after: (() => void)[] = [];
      committed.set(client, after);
      try {
        await client.query("begin");
        const out = await fn(client);
        await client.query("commit");
        committed.delete(client);
        for (const f of after) f();
        return out;
      } catch (err) {
        await client.query("rollback");
        throw err;
      } finally {
        committed.delete(client);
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
// JIT is off: the kernel's queries are short, and a correlated subquery's cost estimate made Postgres compile them for
// hundreds of milliseconds each (415 of a 526 ms spend check).
function connection(cfg: Config, role: "app" | "owner"): pg.ClientConfig {
  if (role === "owner") return { connectionString: cfg.databaseUrl };
  const url = new URL(cfg.databaseUrl);
  const own = url.searchParams.get("options");
  url.searchParams.delete("options");
  return { connectionString: url.toString(), options: [own, "-c jit=off -c role=aidenhq_app"].filter(Boolean).join(" ") };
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

/** A migration file: `NNNN_name.sql` (in the product only `0000_baseline.sql`) or `YYYYMMDDHHMM_name.sql`, a UTC timestamp.
 * Both sort by full file name, the numbered ones first. */
export const MIGRATION_FILE = /^(\d{4}|\d{12})_.+\.sql$/;

// The ledger of an install from before the squash: exactly the 103 files the baseline replaces, by name and sha256 (the
// sha256 of their sorted `name sha256\n` lines).
const SQUASHED = { ledger: "c8026fe107223613ae10c03ec149691ef8e7d80b08a186c098e446650e6772f8", release: "core-2026.12.10.1" };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// Order and edit refusal [R:core.migration-order]. One run holds one advisory lock and one transaction, so a second
// runner waits and then finds everything applied, and a failed file leaves nothing half-applied.
export async function migrate(store: Store, dir: URL): Promise<{ applied: string[] }> {
  const files = (await readdir(dir)).filter((f) => MIGRATION_FILE.test(f)).sort();
  return store.tx(async (tx) => {
    await tx.query("select pg_advisory_xact_lock($1)", [MIGRATE_LOCK]);
    await tx.query("create schema if not exists core_meta");
    await tx.query(
      "create table if not exists core_meta.migrations (name text primary key, sha256 text not null, applied_at timestamptz not null default now())",
    );
    const read = await Promise.all(
      files.map(async (name) => {
        const sql = await readFile(new URL(name, dir), "utf8");
        return { name, sql, sha256: sha256(sql) };
      }),
    );
    const rows = await tx.query<{ name: string; sha256: string }>("select name, sha256 from core_meta.migrations");
    const done = new Map(rows.rows.map((r) => [r.name, r.sha256]));
    const baseline = read.find((m) => m.name === BASELINE_MIGRATION);
    if (baseline && done.size > 0 && !done.has(BASELINE_MIGRATION)) {
      // An install the old files built: its schema is the baseline's, so the baseline is recorded as applied in their place.
      const ledger = [...done].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, sha]) => `${name} ${sha}\n`);
      if (sha256(ledger.join("")) !== SQUASHED.ledger) {
        throw new Error(`this database's ${done.size} migrations from before the baseline are not the ones it replaces: update through ${SQUASHED.release} first`);
      }
      await tx.query("delete from core_meta.migrations");
      await tx.query("insert into core_meta.migrations (name, sha256) values ($1, $2)", [baseline.name, baseline.sha256]);
      done.clear();
      done.set(baseline.name, baseline.sha256);
    }
    const names = new Set(files);
    for (const name of done.keys()) if (!names.has(name)) throw new Error(`applied migration ${name} has no file`);
    const pending = [];
    for (const m of read) {
      const was = done.get(m.name);
      if (/^\s*(begin|commit|rollback)\s*;/im.test(m.sql)) throw new Error(`${m.name} controls its own transaction; the runner owns it`);
      if (was !== undefined && was !== m.sha256) throw new Error(`${m.name} was edited after it was applied`);
      if (was === undefined) pending.push(m);
    }
    for (const m of pending) {
      await tx.query(m.sql);
      await tx.query("insert into core_meta.migrations (name, sha256) values ($1, $2)", [m.name, m.sha256]);
    }
    return { applied: pending.map((m) => m.name) };
  });
}
