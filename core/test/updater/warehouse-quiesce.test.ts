// The legacy warehouse's quiesce and its reset on real Postgres 18 (CI job core-pg), run through legacy-host's own shell
// commands inside the container: once read-only, a fresh session there is read-only too, so the reset must still get through
// (plan Review Focus 5: a rollback that leaves the warehouse read-only cannot restart legacy).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { exec, legacyHost, type Exec, type LegacyRecord } from "../../src/updater/index.ts";

const devCompose = process.env.CORE_PG_COMPOSE ?? fileURLToPath(new URL("../../compose.dev.yaml", import.meta.url));
const compose = ["docker", "compose", "-p", process.env.CORE_PG_PROJECT ?? "core", "-f", devCompose];
const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres";
const urlOf = (name: string) => {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
};

let db = "";
let container = "";
const admin = async (sql: string) => {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
};
const readOnlyDefault = async () => {
  const c = new pg.Client({ connectionString: urlOf(db) });
  await c.connect();
  try {
    return String((await c.query("show default_transaction_read_only")).rows[0]?.default_transaction_read_only);
  } finally {
    await c.end();
  }
};

beforeEach(async () => {
  db = `wh_${randomBytes(4).toString("hex")}`;
  await admin(`create database ${db}`);
  const r = await exec([...compose, "ps", "-q", "postgres"]);
  container = r.out.trim();
  if (!container) throw new Error("the dev Postgres is not running");
});
afterEach(async () => {
  await admin(`drop database if exists ${db} with (force)`);
});

// The warehouse container's own database is the scratch one: POSTGRES_DB is what legacy-host's psql reads.
const intoScratch: Exec = (argv, o) => exec(argv[0] === "docker" && argv[1] === "exec" ? ["docker", "exec", "-e", `POSTGRES_DB=${db}`, ...argv.slice(2)] : argv, o);
const rec = (): LegacyRecord => ({ units: [], containers: [{ id: container, name: "app-warehouse-postgres-1", project: "app-warehouse", service: "postgres", running: true, restart: "unless-stopped" }] });

test("quiesce makes the warehouse read-only and ends other sessions; reset undoes it from a fresh session", async () => {
  const host = legacyHost({ root: "/nonexistent", exec: intoScratch, sleep: async () => undefined });
  const other = new pg.Client({ connectionString: urlOf(db) });
  await other.connect();
  other.on("error", () => undefined);
  await other.query("begin");
  await other.query("create table t (x int)");

  await host.quiesceWarehouse(rec());
  expect(await readOnlyDefault()).toBe("on");
  // The open transaction was ended, not left to commit later.
  await expect(other.query("commit")).rejects.toThrow();
  await other.end().catch(() => undefined);

  // Twice, as a resumed rollback would; then once more on a warehouse that is no longer read-only.
  await host.resetWarehouse(rec());
  await host.resetWarehouse(rec());
  expect(await readOnlyDefault()).toBe("off");
  // A repeated quiesce (a resumed ingress_stopped) converges too.
  await host.quiesceWarehouse(rec());
  await host.quiesceWarehouse(rec());
  expect(await readOnlyDefault()).toBe("on");
  await host.resetWarehouse(rec());
  expect(await readOnlyDefault()).toBe("off");
});

test("what the import cannot carry is dumped whole into the archive: another schema, and a src_ table with no primary key", async () => {
  const host = legacyHost({ root: "/nonexistent", exec: intoScratch, sleep: async () => undefined });
  const c = new pg.Client({ connectionString: urlOf(db) });
  await c.connect();
  try {
    await c.query(`create schema "Odd Schema"; create table "Odd Schema".t (x int); insert into "Odd Schema".t values (1);
      create schema src_mail; create table src_mail.keyless (x int); create table src_mail.keyed (id int primary key);
      create schema app_notes; create table app_notes.n (id int primary key);
      create schema "Odd-Schema"; create table public.mine (x int)`);
  } finally {
    await c.end();
  }
  const dir = mkdtempSync(join(tmpdir(), "wh-archive-"));
  const out = await host.archiveWarehouse(rec(), dir);
  // A table in `public` is someone's data too; two names that clean up alike keep their own files.
  expect(out.map((o) => o.name)).toEqual(["\"Odd Schema\"", "\"Odd-Schema\"", "public", "src_mail.keyless"]);
  expect(new Set(out.map((o) => o.file)).size).toBe(4);
  expect(out.map((o) => o.file)).toContainEqual(expect.stringMatching(/^table-src_mail\.keyless-[0-9a-f]{8}\.dump$/));
  // Custom format: pg_restore's own header.
  for (const o of out) expect(readFileSync(join(dir, o.file)).subarray(0, 5).toString("latin1")).toBe("PGDMP");
  expect(out.every((o) => o.size > 0)).toBe(true);
});
