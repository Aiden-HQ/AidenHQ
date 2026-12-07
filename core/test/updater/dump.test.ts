import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../src/config/index.ts";
import { migrationsDir } from "../../src/lifecycle/index.ts";
import { migrate, openStore } from "../../src/store/index.ts";
import { dockerHost, exec, Paths, type Exec, type Host } from "../../src/updater/index.ts";

// Real Postgres 18 from core/compose.dev.yaml (CI job core-pg): the updater's dump and restore run inside the container.
// CORE_PG_COMPOSE and CORE_PG_PROJECT point it at a private copy (its own project and port) so a local run never shares the
// shared `core` project; CI uses the defaults.
const devCompose = process.env.CORE_PG_COMPOSE ?? fileURLToPath(new URL("../../compose.dev.yaml", import.meta.url));
const compose = ["docker", "compose", "-p", process.env.CORE_PG_PROJECT ?? "core", "-f", devCompose];
const extra = fileURLToPath(new URL("../restart/migrations-extra/", import.meta.url));
const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres";

let db = "";
let dumps = "";
const psql = async (sql: string, on = db) => {
  const r = await exec([...compose, "exec", "-T", "postgres", "psql", "-U", "postgres", "-d", on, "-tAc", sql]);
  if (r.code !== 0) throw new Error(r.err);
  return r.out.trim();
};
const urlOf = (name: string) => {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
};
const migrateWith = async (env: Record<string, string>) => {
  const store = openStore(loadConfig({ DATABASE_URL: urlOf(db) }), { role: "owner" });
  try {
    return (await migrate(store, migrationsDir(env))).applied;
  } finally {
    await store.close();
  }
};
const hostFor = (run: Exec = exec): Host =>
  dockerHost({
    paths: { ...Paths, dumps },
    exec: run,
    compose,
    pg: { db },
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
    verifyRoute: async () => ({ ok: true }),
    exposeLocal: async () => undefined,
    selfReplace: async () => undefined,
  });
const listable = async () => (await exec([...compose, "exec", "-T", "postgres", "pg_restore", "--list"], { stdinFile: join(dumps, "pre-upgrade.dump") })).code === 0;

beforeEach(async () => {
  db = `dump_t_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
  dumps = mkdtempSync(join(tmpdir(), "ahq-dumps-"));
  await psql(`create database ${db}`, "postgres");
  await migrateWith({});
  await psql("create table public.probe (id int primary key); insert into public.probe values (1), (2)");
});
afterEach(async () => {
  await psql(`drop database if exists ${db} with (force)`, "postgres");
});

test("partial dump never replaces the good one", async () => {
  const good = hostFor();
  await good.dump();
  const first = readFileSync(join(dumps, "pre-upgrade.dump"));
  expect(first.length).toBeGreaterThan(0);
  expect(await listable()).toBe(true);
  await psql("insert into public.probe values (3)");

  // pg_dump killed midway: the exit says so, the partial file is removed and the good dump is untouched.
  const killed: Exec = async (argv, o) => {
    if (!o?.stdoutFile) return exec(argv, o);
    const p = Bun.spawn(argv, { stdout: Bun.file(o.stdoutFile), stderr: "pipe" });
    while (!existsSync(o.stdoutFile) || statSync(o.stdoutFile).size === 0) await Bun.sleep(5);
    p.kill(9);
    await p.exited;
    return { code: 137, out: "", err: "killed" };
  };
  await expect(hostFor(killed).dump()).rejects.toThrow("pg_dump failed");
  expect(existsSync(join(dumps, "pre-upgrade.dump.partial"))).toBe(false);
  expect(readFileSync(join(dumps, "pre-upgrade.dump")).equals(first)).toBe(true);
  expect(await listable()).toBe(true);

  // A .partial an updater killed mid-dump left behind is cleaned at the next dump, and the new dump replaces the old one.
  writeFileSync(join(dumps, "pre-upgrade.dump.partial"), "half a dump");
  await good.dump();
  expect(existsSync(join(dumps, "pre-upgrade.dump.partial"))).toBe(false);
  expect(readFileSync(join(dumps, "pre-upgrade.dump")).equals(first)).toBe(false);
  expect(await listable()).toBe(true);
}, 90_000);

test("a dump that does not pass pg_restore --list is never kept", async () => {
  const unreadable: Exec = async (argv, o) => (argv.includes("--list") ? { code: 1, out: "", err: "not a dump" } : exec(argv, o));
  await expect(hostFor(unreadable).dump()).rejects.toThrow("pg_restore --list");
  expect(existsSync(join(dumps, "pre-upgrade.dump"))).toBe(false);
  expect(existsSync(join(dumps, "pre-upgrade.dump.partial"))).toBe(false);
}, 60_000);

test("restore undoes a migration", async () => {
  const host = hostFor();
  const before = await host.installedSchema();
  expect(before).toBe(Number(await psql("select count(*) from core_meta.migrations")));
  await host.dump();
  expect(await migrateWith({ AIDENHQ_MIGRATIONS_EXTRA: extra })).toEqual(["0100_upgrade_probe.sql"]);
  expect(await host.installedSchema()).toBe(before + 1);
  await psql("delete from public.probe where id = 2");

  await host.restoreDump();
  expect(await host.installedSchema()).toBe(before);
  expect(await psql("select to_regclass('public.upgrade_probe') is null")).toBe("t");
  expect(await psql("select string_agg(id::text, ',' order by id) from public.probe")).toBe("1,2");
  // The migration applies cleanly again on the restored database.
  expect(await migrateWith({ AIDENHQ_MIGRATIONS_EXTRA: extra })).toEqual(["0100_upgrade_probe.sql"]);
  expect(await host.dbBytes()).toBeGreaterThan(0);
}, 90_000);

test("a table never migrated reads as schema 0", async () => {
  await psql("drop schema core_meta cascade");
  expect(await hostFor().installedSchema()).toBe(0);
});
