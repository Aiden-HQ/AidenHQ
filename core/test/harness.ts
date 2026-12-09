import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { loadConfig } from "../src/config/index.ts";
import { migrate, openStore, type Store } from "../src/store/index.ts";

export const migrationsDir = new URL("../migrations/", import.meta.url);
const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres";
const HARNESS_LOCK = 7_204_118_002;

type EmptyDb = { store: Store; url: string; drop(): Promise<void> };
type TestDb = EmptyDb & { owner: Store };

const urlFor = (name: string) => {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
};

// CREATE DATABASE cannot run in a transaction and needs the template idle, so every admin step holds one session lock.
async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query("select pg_advisory_lock($1)", [HARNESS_LOCK]);
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function template(c: pg.Client): Promise<string> {
  const hash = createHash("sha256");
  for (const f of readdirSync(migrationsDir).sort()) hash.update(f).update(readFileSync(new URL(f, migrationsDir)));
  const name = `core_tpl_${hash.digest("hex").slice(0, 12)}`;
  if ((await c.query("select 1 from pg_database where datname = $1", [name])).rowCount) return name;
  const building = `core_bld_${randomBytes(4).toString("hex")}`;
  await c.query(`create database ${building}`);
  const store = openStore(loadConfig({ DATABASE_URL: urlFor(building) }), { role: "owner" });
  try {
    await migrate(store, migrationsDir);
  } finally {
    await store.close();
  }
  await c.query(`alter database ${building} rename to ${name}`);
  return name;
}

const dropDb = (name: string) => admin((c) => c.query(`drop database if exists ${name} with (force)`));

// `store` runs as the app role on the migrated copy; `owner` keeps the login role for fixtures that need DDL.
export async function withDb(): Promise<TestDb> {
  const name = `core_t_${randomBytes(6).toString("hex")}`;
  await admin(async (c) => c.query(`create database ${name} template ${await template(c)}`));
  const url = urlFor(name);
  const cfg = loadConfig({ DATABASE_URL: url });
  const store = openStore(cfg);
  const owner = openStore(cfg, { role: "owner" });
  return {
    store,
    owner,
    url,
    async drop() {
      await Promise.all([store.close(), owner.close()]);
      await dropDb(name);
    },
  };
}

// The name of a test database from its url (a held database is cloned by name).
export const dbNameOf = (url: string) => new URL(url).pathname.slice(1);

// A copy of an idle database (no session on it, as CREATE DATABASE needs): a state built once and cloned per test, at the
// cost of a file copy instead of rebuilding it. `store` and `owner` as `withDb` opens them.
export async function cloneDb(source: string): Promise<TestDb> {
  const name = `core_t_${randomBytes(6).toString("hex")}`;
  await admin((c) => c.query(`create database ${name} template ${source}`));
  const url = urlFor(name);
  const cfg = loadConfig({ DATABASE_URL: url });
  const store = openStore(cfg);
  const owner = openStore(cfg, { role: "owner" });
  return {
    store,
    owner,
    url,
    async drop() {
      await Promise.all([store.close(), owner.close()]);
      await dropDb(name);
    },
  };
}

// The same for a database no migration was run on (only an owner store).
export async function cloneEmptyDb(source: string): Promise<EmptyDb> {
  const name = `core_t_${randomBytes(6).toString("hex")}`;
  await admin((c) => c.query(`create database ${name} template ${source}`));
  const url = urlFor(name);
  const store = openStore(loadConfig({ DATABASE_URL: url }), { role: "owner" });
  return {
    store,
    url,
    async drop() {
      await store.close();
      await dropDb(name);
    },
  };
}

// Waits until the server has closed every session on a database a test just released (a clone needs it idle).
export async function waitIdle(name: string): Promise<void> {
  await admin(async (c) => {
    for (let i = 0; i < 200; i++) {
      if ((await c.query("select 1 from pg_stat_activity where datname = $1", [name])).rowCount === 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`${name} still has sessions`);
  });
}

// Drops a database by name (a template nobody clones any more).
export const dropByName = dropDb;

// Nothing is migrated yet, so the app role may not exist: `store` is an owner store.
export async function emptyDb(): Promise<EmptyDb> {
  const name = `core_t_${randomBytes(6).toString("hex")}`;
  await admin((c) => c.query(`create database ${name}`));
  const url = urlFor(name);
  const store = openStore(loadConfig({ DATABASE_URL: url }), { role: "owner" });
  return {
    store,
    url,
    async drop() {
      await store.close();
      await dropDb(name);
    },
  };
}

// Module and source logins are cluster-wide roles tagged with their database's name; a dropped test database takes its own.
export async function dropModuleRoles(url: string) {
  const db = new URL(url).pathname.slice(1);
  const tag = createHash("sha256").update(db).digest("hex").slice(0, 8);
  await admin(async (c) => {
    const { rows } = await c.query("select rolname from pg_roles where rolname like $1 or rolname like $2 or rolname like $3", [`mod\\_${tag}\\_%`, `src\\_${tag}\\_%`, `app\\_${tag}\\_%`]);
    for (const r of rows) await c.query(`drop role if exists ${pg.escapeIdentifier(String(r.rolname))}`);
  });
}
