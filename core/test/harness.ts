import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { loadConfig } from "../src/config/index.ts";
import { migrate, openStore, type Store } from "../src/store/index.ts";

export const migrationsDir = new URL("../migrations/", import.meta.url);
const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres";
const HARNESS_LOCK = 7_204_118_002;

type TestDb = { store: Store; url: string; drop(): Promise<void> };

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
  const store = openStore(loadConfig({ DATABASE_URL: urlFor(building) }));
  try {
    await migrate(store, migrationsDir);
  } finally {
    await store.close();
  }
  await c.query(`alter database ${building} rename to ${name}`);
  return name;
}

async function create(name: string): Promise<TestDb> {
  const url = urlFor(name);
  const store = openStore(loadConfig({ DATABASE_URL: url }));
  return {
    store,
    url,
    async drop() {
      await store.close();
      await admin((c) => c.query(`drop database if exists ${name} with (force)`));
    },
  };
}

export async function withDb(): Promise<TestDb> {
  const name = `core_t_${randomBytes(6).toString("hex")}`;
  await admin(async (c) => c.query(`create database ${name} template ${await template(c)}`));
  return create(name);
}

export async function emptyDb(): Promise<TestDb> {
  const name = `core_t_${randomBytes(6).toString("hex")}`;
  await admin((c) => c.query(`create database ${name}`));
  return create(name);
}
