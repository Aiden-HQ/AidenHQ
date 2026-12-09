import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import pg from "pg";
import { z } from "zod";

// Read-only access to the frozen legacy stores. SQLite files open `readOnly`; the warehouse and the Paperclip snapshot
// are read through `default_transaction_read_only = on`. Every row read goes through a Zod schema, so a store whose
// shape drifted from `LEGACY_RELEASE` fails loudly, naming the table, instead of importing half a row.

export type LegacySources = {
  // The legacy checkout's root: `data/` holds the SQLite stores and the memory files.
  root: string;
  // The scratch schema the cutover restored Paperclip's dump into (Decision 5), in the new Postgres.
  pcSchema: string;
  // The legacy warehouse, read-only; null when legacy has none (its warehouse app was never deployed): nothing of it to carry.
  warehouseUrl: string | null;
};

export type Sqlite = { path: string; rows<T>(schema: z.ZodType<T>, sql: string, ...params: SQLInputValue[]): T[]; tables(): string[]; close(): void };

/**
 * A legacy SQLite file opened read-only. The cutover mounts legacy read-only, where SQLite cannot create a WAL index: a
 * store whose writer closed cleanly (no `-wal` beside it) is fully checkpointed and opens `immutable`; one with a `-wal`
 * (a live writer, or one stopped hard) opens through its existing WAL files.
 */
export function readOnlySqlite(path: string): DatabaseSync {
  if (existsSync(`${path}-wal`)) return new DatabaseSync(path, { readOnly: true });
  const url = pathToFileURL(path);
  url.searchParams.set("immutable", "1");
  return new DatabaseSync(url, { readOnly: true });
}

/** Opens one legacy SQLite store read-only, or undefined when the install never had it. */
export function openSqlite(root: string, rel: string): Sqlite | undefined {
  const path = join(root, rel);
  if (!existsSync(path)) return undefined;
  const db = readOnlySqlite(path);
  db.exec("PRAGMA busy_timeout = 15000");
  return {
    path: rel,
    rows<T>(schema: z.ZodType<T>, sql: string, ...params: SQLInputValue[]): T[] {
      return db
        .prepare(sql)
        .all(...params)
        .map((r, i) => {
          const parsed = schema.safeParse(r);
          if (!parsed.success) throw new Error(`${rel}: row ${i} of "${sql.slice(0, 80)}" does not match the legacy shape: ${parsed.error.message}`);
          return parsed.data;
        });
    },
    tables: () =>
      db
        .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")
        .all()
        .map((r) => z.object({ name: z.string() }).parse(r).name),
    close: () => db.close(),
  };
}

/** Runs `fn` with each store open, closing them after, so no reader outlives the stage. */
export async function withSqlite<T>(root: string, rels: readonly string[], fn: (dbs: Map<string, Sqlite>) => Promise<T>): Promise<T> {
  const dbs = new Map<string, Sqlite>();
  try {
    for (const rel of rels) {
      const db = openSqlite(root, rel);
      if (db) dbs.set(rel, db);
    }
    return await fn(dbs);
  } finally {
    for (const db of dbs.values()) db.close();
  }
}

const STORE_FILE = /\.(db|sqlite3?)$/;
// A `.db` file without the SQLite header is not a store (some services keep other formats under that name). One this user cannot
// read counts as one: the census then names it (an unnamed one is archived by the cutover, which reads it as root).
function isSqlite(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "EACCES") return true;
    throw e;
  }
  try {
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, 16, 0);
    return head.toString("latin1") === "SQLite format 3\0";
  } finally {
    closeSync(fd);
  }
}
/** Every SQLite file under `data/`, relative to the root, so the census sees stores the map does not name. */
// scripts/restore.sh moves what a restore replaced to `data/.pre-restore-<stamp>`: a copy, never a live store, and it may hold another
// user's files (a Postgres data directory), so the walks never enter it.
const ASIDE = /^\.pre-restore-/;

/** `skip`: folders (by path under the root, with a trailing `/`) never entered, such as a module folder archived whole. */
export function sqliteFiles(root: string, skip: (dir: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) { if (!ASIDE.test(name) && !skip(`${relative(root, p)}/`)) walk(p); }
      else if (st.isFile() && STORE_FILE.test(name) && isSqlite(p)) out.push(relative(root, p));
    }
  };
  const data = join(root, "data");
  if (existsSync(data)) walk(data);
  return out.sort();
}

/** Every JSON file under `data/`, relative to the root: the JSON state some legacy services keep instead of a store. */
export function jsonFiles(root: string, skip: (dir: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p, { throwIfNoEntry: false });
      if (st?.isDirectory()) { if (!ASIDE.test(name) && !skip(`${relative(root, p)}/`)) walk(p); }
      else if (st?.isFile() && name.endsWith(".json")) out.push(relative(root, p));
    }
  };
  const data = join(root, "data");
  if (existsSync(data)) walk(data);
  return out.sort();
}

export type ReadOnlyPg = { rows<T>(schema: z.ZodType<T>, sql: string, params?: unknown[]): Promise<T[]>; end(): Promise<void> };

/**
 * A read-only Postgres reader: every transaction it opens is read-only, so nothing it runs can write legacy. `settings`
 * are extra session settings (the warehouse fixes one text form for hashing); values must hold no spaces.
 */
export function readOnlyPg(url: string, settings: Record<string, string> = {}): ReadOnlyPg {
  const extra = Object.entries({ default_transaction_read_only: "on", ...settings }).map(([k, v]) => `-c ${k}=${v}`);
  const pool = new pg.Pool({ connectionString: url, max: 2, options: extra.join(" ") });
  return {
    async rows<T>(schema: z.ZodType<T>, sql: string, params: unknown[] = []): Promise<T[]> {
      const { rows } = await pool.query(sql, params);
      return rows.map((r, i) => {
        const parsed = schema.safeParse(r);
        if (!parsed.success) throw new Error(`row ${i} of "${sql.slice(0, 80)}" does not match the legacy shape: ${parsed.error.message}`);
        return parsed.data;
      });
    },
    end: () => pool.end(),
  };
}

// SQLite stores keep times as epoch ms integers or ISO text; both parse to a Date.
export const legacyTime = z.union([z.number(), z.string()]).transform((v, ctx) => {
  const d = new Date(typeof v === "number" ? v : Date.parse(v));
  if (Number.isNaN(d.getTime())) {
    ctx.addIssue({ code: "custom", message: `not a time: ${String(v)}` });
    return z.NEVER;
  }
  return d;
});
