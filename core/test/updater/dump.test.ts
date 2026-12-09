import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../src/config/index.ts";
import { migrationsDir } from "../../src/lifecycle/index.ts";
import { migrate, openStore } from "../../src/store/index.ts";
import { dockerHost, exec, Paths, restorableRoles, type Exec, type Host } from "../../src/updater/index.ts";
import { compose, devPgTest } from "./dev-pg.ts";

// Real Postgres 18 from core/compose.dev.yaml (CI job core-pg): the updater's dump and restore run inside the container.
// CORE_PG_COMPOSE and CORE_PG_PROJECT point it at a private copy (its own project and port) so a local run never shares the
// shared `core` project; CI uses the defaults.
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
const hostFor = (run: Exec = exec): Host & { restoreRoles(): Promise<void> } =>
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
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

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

devPgTest("partial dump never replaces the good one", async () => {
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

devPgTest("a dump that does not pass pg_restore --list is never kept", async () => {
  const unreadable: Exec = async (argv, o) => (argv.includes("--list") ? { code: 1, out: "", err: "not a dump" } : exec(argv, o));
  await expect(hostFor(unreadable).dump()).rejects.toThrow("pg_restore --list");
  expect(existsSync(join(dumps, "pre-upgrade.dump"))).toBe(false);
  expect(existsSync(join(dumps, "pre-upgrade.dump.partial"))).toBe(false);
}, 60_000);

devPgTest("restore undoes a migration", async () => {
  const host = hostFor();
  const before = await host.installedSchema();
  expect(before).toBe(Number(await psql("select count(*) from core_meta.migrations")));
  await host.dump();
  // The release record binds the dump to its roles; restore checks both before it applies either.
  writeFileSync(join(dumps, "pre-upgrade.dump.release"), JSON.stringify({ from: null, sha256: sha(join(dumps, "pre-upgrade.dump")), roles: sha(join(dumps, "pre-upgrade.roles.sql")) }));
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

test("a restore refuses a dump and roles from different backups before it touches the database", async () => {
  dumps = mkdtempSync(join(tmpdir(), "ahq-dumps-"));
  writeFileSync(join(dumps, "pre-upgrade.dump"), "dump-a");
  writeFileSync(join(dumps, "pre-upgrade.roles.sql"), "CREATE ROLE b;");
  const ran: string[] = [];
  const fake: Exec = async (argv) => {
    ran.push(argv.join(" "));
    return { code: 0, out: "", err: "" };
  };
  const record = join(dumps, "pre-upgrade.dump.release");
  // A dump replaced after its record (the backup was cut short).
  writeFileSync(record, JSON.stringify({ from: null, sha256: "dump-hash", roles: "roles-hash" }));
  await expect(hostFor(fake).restoreDump()).rejects.toThrow("the dump on disk is not the one its release record was written for");
  expect(ran).toEqual([]);
  // Roles replaced after the record, beside the dump it names.
  writeFileSync(record, JSON.stringify({ from: null, sha256: sha(join(dumps, "pre-upgrade.dump")), roles: "roles-hash" }));
  await expect(hostFor(fake).restoreDump()).rejects.toThrow("the roles file on disk is not the one the dump's release record was written for");
  expect(ran).toEqual([]);
});

test("a dump made before roles were recorded restores on its own host without a roles file", async () => {
  dumps = mkdtempSync(join(tmpdir(), "ahq-dumps-"));
  writeFileSync(join(dumps, "pre-upgrade.dump"), "dump-a");
  writeFileSync(join(dumps, "pre-upgrade.roles.sql"), "CREATE ROLE stale;");
  writeFileSync(join(dumps, "pre-upgrade.dump.release"), JSON.stringify({ from: null, sha256: sha(join(dumps, "pre-upgrade.dump")) }));
  const ran: string[] = [];
  const fake: Exec = async (argv) => {
    ran.push(argv.join(" "));
    return { code: 0, out: "", err: "" };
  };
  await hostFor(fake).restoreDump({ roles: false });
  // The cluster keeps its own roles: no psql applies the file beside the older record, and the dump still restores.
  expect(ran.some((c) => c.includes("psql"))).toBe(false);
  expect(ran.some((c) => c.includes("pg_restore"))).toBe(true);
});

devPgTest("a table never migrated reads as schema 0", async () => {
  await psql("drop schema core_meta cascade");
  expect(await hostFor().installedSchema()).toBe(0);
});

test("the roles file leaves the superuser out and makes each role only where it is missing", () => {
  const sql = ["CREATE ROLE aidenhq_app;", "ALTER ROLE aidenhq_app WITH NOLOGIN;", "CREATE ROLE postgres;", "ALTER ROLE postgres WITH SUPERUSER LOGIN PASSWORD 'SCRAM-SHA-256$x';", 'CREATE ROLE "mod_ab_r_code-review";', "GRANT aidenhq_app TO postgres GRANTED BY postgres;"].join("\n");
  expect(restorableRoles(sql).split("\n")).toEqual([
    "DO $$ BEGIN CREATE ROLE aidenhq_app; EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
    "ALTER ROLE aidenhq_app WITH NOLOGIN;",
    'DO $$ BEGIN CREATE ROLE "mod_ab_r_code-review"; EXCEPTION WHEN duplicate_object THEN NULL; END $$;',
    "GRANT aidenhq_app TO postgres GRANTED BY postgres;",
  ]);
});

devPgTest("a dump keeps the cluster's roles beside it: a lost login comes back with its password, and an existing one is left", async () => {
  const role = `mod_t_r_${db.slice(-6)}`;
  await psql(`create role "${role}" login password 'pw-${role}'`, "postgres");
  const verifier = await psql(`select rolpassword from pg_authid where rolname = '${role}'`, "postgres");
  const host = hostFor();
  await host.dump();
  const roles = readFileSync(join(dumps, "pre-upgrade.roles.sql"), "utf8");
  expect(statSync(join(dumps, "pre-upgrade.roles.sql")).mode & 0o777).toBe(0o600);
  expect(roles).not.toMatch(/^(CREATE|ALTER) ROLE postgres/m);
  // Applied over a cluster that still has every role, nothing fails; over one that lost the login, it is back as it was.
  await host.restoreRoles();
  await psql(`drop role "${role}"`, "postgres");
  await host.restoreRoles();
  expect(await psql(`select rolpassword from pg_authid where rolname = '${role}'`, "postgres")).toBe(verifier);
  // A rollback's restore brings the roles back first (a migration since may have renamed one the dump names).
  await psql(`drop role "${role}"`, "postgres");
  await host.restoreDump();
  expect(await psql(`select rolpassword from pg_authid where rolname = '${role}'`, "postgres")).toBe(verifier);
  await psql(`drop role "${role}"`, "postgres");
}, 60_000);
