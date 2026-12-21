import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { z } from "zod";
import { BASELINE_MIGRATION, WorkspaceId, log } from "../kinds/index.ts";
import { backoff } from "@aidenhq/core-sdk";

export { cut, LIMIT, list, type List } from "./list.ts";
export { lockNumbering, lockDeclarations, lockPart, lockChat, lockBlockers, lockTeam, tryLockRoutine, lockAppsReconcile, lockIncident, lockSigninPage, lockSpendPage, lockAutonomy, lockRevisions, lockHostRevisions, lockNotice, lockNotifyBrake, lockSpendKey, lockOutsideAdmit, lockOutsideSpend, lockBoundStart, lockMemory, lockAgentsRead, lockAppRole, lockAppRoute, lockAppThread, lockSummon, lockKeyWraps, lockSetupLink, lockProof, lockAppSchema, lockFiling, lockVolume, tryLockVolume, lockCredentials } from "./locks.ts";
import { lockMigrations } from "./locks.ts";
export { setBySql } from "./set-by.ts";
export { RESERVED_TABLES, scopesEmpty, sourceEmpty, type RowsQuery } from "./source-probe.ts";
export type Tx = pg.PoolClient;
/** Every workspace of the install. */
export const workspaces = async (store: { pool: pg.Pool }): Promise<WorkspaceId[]> => (await store.pool.query("select id from core.workspaces")).rows.map((r) => WorkspaceId.parse(r.id));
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

export function openStore(databaseUrl: string, o: { role: "app" | "owner" } = { role: "app" }): Store {
  const conn = connection(z.url({ protocol: /^postgres(ql)?$/ }).parse(databaseUrl), o.role);
  const pool = new pg.Pool(conn);
  pool.on("error", (err) => log("error", "store", "idle connection failed", err.message));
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
function connection(databaseUrl: string, role: "app" | "owner"): pg.ClientConfig {
  if (role === "owner") return { connectionString: databaseUrl };
  const url = new URL(databaseUrl);
  const own = url.searchParams.get("options");
  url.searchParams.delete("options");
  return { connectionString: url.toString(), options: [own, "-c jit=off -c role=aidenhq_app"].filter(Boolean).join(" ") };
}

async function listenOn(conn: pg.ClientConfig, channel: string, h: Listener, closed: () => void): Promise<{ close(): Promise<void> }> {
  let client: pg.Client | undefined;
  let stopped = false;
  let failures = 0;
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
    failures = 0;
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
          () => { failures++; retry(); },
        );
      }, backoff(failures, { firstMs: 1000, maxMs: 30_000 }));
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
  pool.on("error", (err) => log("error", "store", `${user} database connection failed`, err.message));
  const who = await pool.query("select current_user as u");
  if (who.rows[0]?.u !== user) {
    await pool.end();
    throw new Error(`the database login came up as ${String(who.rows[0]?.u)}, not ${user}`);
  }
  return pool;
}

/** A migration file: `NNNN_name.sql` (in the product only the baseline) or `YYYYMMDDHHMM_name.sql`, a UTC timestamp.
 * Both sort by full file name, the numbered ones first. */
export const MIGRATION_FILE = /^(\d{4}|\d{12})_.+\.sql$/;

// A file may declare, beside it in `<file>.accepted`, its own sha first and then the ledger shas a shipped release left
// for it in another form (one sha256 per line; blank and `#` lines skipped). Only that file, at that sha, accepts them.
// Core and module migrations both read it.
export function acceptedLedgerShas(dir: string, file: string, sha: string): Set<string> {
  const at = join(dir, `${file}.accepted`);
  if (!existsSync(at)) return new Set();
  const lines = readFileSync(at, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const [current, ...before] = lines.filter((l) => /^[0-9a-f]{64}$/.test(l));
  return current === sha ? new Set(before) : new Set();
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
// A squash's baseline names the ledger it replaces on its first line: the sha256 of the replaced files' sorted `name sha256\n`
// lines, and the release whose migrator a host below them updates through first.
const REPLACES = /^-- replaces: ([0-9a-f]{64}) through (\S+)\n/;

// Order and edit refusal [R:core.migration-order]. One run holds one advisory lock and one transaction, so a second
// runner waits and then finds everything applied, and a failed file leaves nothing half-applied.
export async function migrate(store: Store, dir: URL): Promise<{ applied: string[] }> {
  const files = (await readdir(dir)).filter((f) => MIGRATION_FILE.test(f)).sort();
  return store.tx(async (tx) => {
    await lockMigrations(tx);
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
    const names = new Set(files);
    const baseline = read.find((m) => m.name === BASELINE_MIGRATION);
    if (baseline && done.size > 0 && !done.has(baseline.name)) {
      // A ledger from before a squash (ADR 0042): the rows no file names any more must be exactly the files the baseline
      // replaced, and then the baseline is recorded in their place, not applied. Rows of files after the squash stay.
      const replaces = REPLACES.exec(baseline.sql);
      const gone = [...done.keys()].filter((n) => !names.has(n)).sort();
      if (!replaces || sha256(gone.map((n) => `${n} ${done.get(n)}\n`).join("")) !== replaces[1]) {
        throw new Error(`this database's migrations are from before the baseline: update through ${replaces?.[2] ?? "core-2026.12.10.22"} first`);
      }
      await tx.query("delete from core_meta.migrations where name = any($1)", [gone]);
      await tx.query("insert into core_meta.migrations (name, sha256) values ($1, $2)", [baseline.name, baseline.sha256]);
      for (const n of gone) done.delete(n);
      done.set(baseline.name, baseline.sha256);
    }
    for (const name of done.keys()) if (!names.has(name)) throw new Error(`applied migration ${name} has no file`);
    const pending = [];
    for (const m of read) {
      const was = done.get(m.name);
      if (/^\s*(begin|commit|rollback)\s*;/im.test(m.sql)) throw new Error(`${m.name} controls its own transaction; the runner owns it`);
      if (was !== undefined && was !== m.sha256) {
        // A shipped form the file declares as accepted counts as applied; the ledger takes the current sha, so every host's
        // ledger matches again (a later squash names one ledger).
        if (!acceptedLedgerShas(fileURLToPath(dir), m.name, m.sha256).has(was)) throw new Error(`${m.name} was edited after it was applied`);
        await tx.query("update core_meta.migrations set sha256 = $2 where name = $1", [m.name, m.sha256]);
      }
      if (was === undefined) pending.push(m);
    }
    for (const m of pending) {
      await tx.query(m.sql);
      await tx.query("insert into core_meta.migrations (name, sha256) values ($1, $2)", [m.name, m.sha256]);
    }
    return { applied: pending.map((m) => m.name) };
  });
}
