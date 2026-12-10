import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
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

devPgTest("roles of other databases changing mid-dump do not restart it", async () => {
  // Another database's owner and grants live in the cluster-wide pg_shdepend rows: churning them on every pg_dump must not count.
  const made: string[] = [];
  const churn: Exec = async (argv, o) => {
    if (!o?.stdoutFile) return exec(argv, o);
    const name = `${db}_o${made.length}`;
    made.push(name);
    await psql(`create role ${name} login`, "postgres");
    await psql(`create database ${name} owner ${name}`, "postgres");
    return exec(argv, o);
  };
  try {
    await hostFor(churn).dump();
    expect(statSync(join(dumps, "pre-upgrade.dump")).size).toBeGreaterThan(0);
    expect(made).toHaveLength(1);
  } finally {
    for (const name of made) {
      await psql(`drop database if exists ${name} with (force)`, "postgres");
      await psql(`drop role if exists ${name}`, "postgres");
    }
  }
}, 60_000);

devPgTest("a dump that does not decode with pg_restore is never kept", async () => {
  const unreadable: Exec = async (argv, o) => (argv.includes("--file=/dev/null") ? { code: 1, out: "", err: "not a dump" } : exec(argv, o));
  await expect(hostFor(unreadable).dump()).rejects.toThrow("decoding the dump with pg_restore");
  expect(existsSync(join(dumps, "pre-upgrade.dump"))).toBe(false);
  expect(existsSync(join(dumps, "pre-upgrade.dump.partial"))).toBe(false);
}, 60_000);

devPgTest("restore undoes a migration", async () => {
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

devPgTest("a table never migrated reads as schema 0", async () => {
  await psql("drop schema core_meta cascade");
  expect(await hostFor().installedSchema()).toBe(0);
});

test("the roles file keeps the named roles only, leaves the superuser out and makes each role only where it is missing", () => {
  const sql = [
    "CREATE ROLE aidenhq_app;",
    "ALTER ROLE aidenhq_app WITH NOLOGIN;",
    "CREATE ROLE postgres;",
    "ALTER ROLE postgres WITH SUPERUSER LOGIN PASSWORD 'SCRAM-SHA-256$x';",
    'CREATE ROLE "mod_ab_r_code-review";',
    'ALTER ROLE "mod_ab_r_code-review" SET statement_timeout TO \'60s\';',
    "CREATE ROLE mod_cd_r_other;",
    "ALTER ROLE mod_cd_r_other WITH LOGIN;",
    "GRANT aidenhq_app TO postgres GRANTED BY postgres;",
    "GRANT aidenhq_app TO mod_cd_r_other WITH INHERIT TRUE GRANTED BY postgres;",
    "GRANT SET ON PARAMETER work_mem TO mod_cd_r_other;",
  ].join("\n");
  expect(restorableRoles(sql, new Set(["aidenhq_app", "postgres", "mod_ab_r_code-review"])).split("\n")).toEqual([
    "DO $$ BEGIN CREATE ROLE aidenhq_app; EXCEPTION WHEN duplicate_object THEN NULL; END $$;",
    "ALTER ROLE aidenhq_app WITH NOLOGIN;",
    'DO $$ BEGIN CREATE ROLE "mod_ab_r_code-review"; EXCEPTION WHEN duplicate_object THEN NULL; END $$;',
    'ALTER ROLE "mod_ab_r_code-review" SET statement_timeout TO \'60s\';',
    "GRANT aidenhq_app TO postgres GRANTED BY postgres;",
  ]);
  expect(() => restorableRoles("GRANT something odd;", new Set())).toThrow("cannot read");
});

devPgTest("a dump keeps the roles its database names beside it: a lost login comes back with its password and settings, and an existing one is left", async () => {
  const role = `mod_t_r_${db.slice(-6)}`;
  const member = `mod_t_m_${db.slice(-6)}`;
  // A login with CONNECT on the database, and one linked to it only by membership.
  await psql(`create role "${role}" login password 'pw-${role}'`, "postgres");
  await psql(`grant connect on database ${db} to "${role}"`, "postgres");
  await psql(`alter role "${role}" set statement_timeout = '42s'`, "postgres");
  // A comment spans lines, which a line filter cannot cut: the roles file carries none.
  await psql(`comment on role "${role}" is 'two\nlines'`, "postgres");
  await psql(`create role "${member}" nologin`, "postgres");
  await psql(`grant "${role}" to "${member}"`, "postgres");
  // A role named only by a setting in this database.
  const tuned = `mod_t_s_${db.slice(-6)}`;
  await psql(`create role "${tuned}" nologin`, "postgres");
  await psql(`alter role "${tuned}" in database ${db} set work_mem = '4MB'`, "postgres");
  const verifier = await psql(`select rolpassword from pg_authid where rolname = '${role}'`, "postgres");
  const host = hostFor();
  try {
    await host.dump();
    const roles = readFileSync(join(dumps, "pre-upgrade.roles.sql"), "utf8");
    expect(statSync(join(dumps, "pre-upgrade.roles.sql")).mode & 0o777).toBe(0o600);
    expect(roles).not.toMatch(/^(CREATE|ALTER) ROLE postgres/m);
    expect(roles).toContain(`CREATE ROLE ${tuned};`);
    expect(roles).not.toContain("COMMENT");
    const lost = async () => {
      await psql(`revoke connect on database ${db} from "${role}"`, "postgres");
      await psql(`drop role "${member}"`, "postgres");
      await psql(`drop role "${role}"`, "postgres");
    };
    const back = async () => {
      expect(await psql(`select rolpassword from pg_authid where rolname = '${role}'`, "postgres")).toBe(verifier);
      expect(await psql(`select array_to_string(rolconfig, ',') from pg_roles where rolname = '${role}'`, "postgres")).toBe("statement_timeout=42s");
      expect(await psql(`select pg_has_role('${member}', '${role}', 'member')`, "postgres")).toBe("t");
    };
    // Applied over a cluster that still has every role, nothing fails; over one that lost the logins, they are back as they were.
    await host.restoreRoles();
    await lost();
    await host.restoreRoles();
    await back();
    // A rollback's restore brings the roles back first (a migration since may have renamed one the dump names), and the
    // database's CONNECT grant with the database.
    await lost();
    await host.restoreDump();
    await back();
    expect(await psql(`select has_database_privilege('${role}', '${db}', 'connect')`, "postgres")).toBe("t");
  } finally {
    await psql(`revoke connect on database ${db} from "${role}"`, "postgres").catch(() => undefined);
    await psql(`drop role if exists "${member}"`, "postgres");
    await psql(`drop role if exists "${role}"`, "postgres");
    await psql(`alter role "${tuned}" in database ${db} reset all`, "postgres").catch(() => undefined);
    await psql(`drop role if exists "${tuned}"`, "postgres");
  }
}, 60_000);

devPgTest("restoring the roles never touches another database's logins, so their writes meanwhile do not fail it", async () => {
  // A second database on the cluster (a parallel test world, or another install sharing it) with its own login, which it alters
  // while this database's roles are restored. A replay of every role in the cluster rewrites that login too and fails with
  // "tuple concurrently updated" once the other database's change commits.
  const other = `${db}_x`;
  const login = `mod_t_x_${db.slice(-6)}`;
  await psql(`create database ${other}`, "postgres");
  await psql(`create role "${login}" login password 'x'`, "postgres");
  await psql(`grant connect on database ${other} to "${login}"`, "postgres");
  // Granted to the superuser too (as a cutover grants its app to the owner): the superuser's memberships do not pull it in.
  await psql(`grant "${login}" to postgres`, "postgres");
  const writer = new pg.Client({ connectionString: urlOf(other) });
  await writer.connect();
  try {
    const host = hostFor();
    await host.dump();
    expect(readFileSync(join(dumps, "pre-upgrade.roles.sql"), "utf8")).not.toContain(login);
    await writer.query("begin");
    await writer.query(`alter role "${login}" password 'y'`);
    let settled = false;
    const restored = host.restoreRoles().finally(() => (settled = true));
    restored.catch(() => undefined);
    // Commit once the restore has finished or is waiting on the login's lock (the replay that touches it).
    while (!settled && (await psql("select count(*) from pg_stat_activity where datname = 'postgres' and wait_event_type = 'Lock'", "postgres")) === "0") await Bun.sleep(20);
    await writer.query("commit");
    await restored;
  } finally {
    await writer.end();
    await psql(`drop database if exists ${other} with (force)`, "postgres");
    await psql(`drop role if exists "${login}"`, "postgres");
  }
}, 60_000);
