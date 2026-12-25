import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { exec, restorableRoles } from "../../src/updater/index.ts";
import { compose, pgTest } from "../gates.ts";
import { until } from "../until.ts";
import { current, db, dumps, gens, hostFor, psql, published, runs, urlOf, useDumpDatabase } from "./dump-db.ts";

// Real Postgres 18 from core/compose.dev.yaml (CI job core-pg), as dump-db.ts: the updater's dump and restore run inside the container.
useDumpDatabase();

pgTest("a dump that does not decode with pg_restore is never published", async () => {
  const unreadable: Parameters<typeof hostFor>[0] = async (argv, o) => (runs(argv, "pg_restore -l /db") ? { code: 1, out: "", err: "not a dump" } : exec(argv, o));
  await expect(hostFor(unreadable).dump()).rejects.toThrow("decoding the dump with pg_restore");
  expect(current()).toBeNull();
  expect(gens()).toEqual([]);
}, 60_000);

pgTest("the decode reads every data file: a corrupt one fails it", async () => {
  // The dump is corrupted between pg_dump and the decode.
  const corrupt: Parameters<typeof hostFor>[0] = async (argv, o) => {
    if (runs(argv, "pg_restore -l /db")) {
      const dir = (argv[argv.indexOf("-v") + 1] ?? "").split(":")[0] ?? "";
      const data = readdirSync(dir).find((f) => f.endsWith(".dat.zst")) ?? "";
      writeFileSync(join(dir, data), "not zstd");
    }
    return exec(argv, o);
  };
  await expect(hostFor(corrupt).dump()).rejects.toThrow("decoding the dump with pg_restore");
  expect(gens()).toEqual([]);
}, 60_000);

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

pgTest("a dump keeps the roles its database names beside it: a lost login comes back with its password and settings, and an existing one is left", async () => {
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
    const rolesFile = (await published()).roles;
    const roles = readFileSync(rolesFile, "utf8");
    expect(statSync(rolesFile).mode & 0o777).toBe(0o600);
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

pgTest("restoring the roles never touches another database's logins, so their writes meanwhile do not fail it", async () => {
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
    expect(readFileSync((await published()).roles, "utf8")).not.toContain(login);
    await writer.query("begin");
    await writer.query(`alter role "${login}" password 'y'`);
    let settled = false;
    const restored = host.restoreRoles().finally(() => (settled = true));
    restored.catch(() => undefined);
    // Commit once the restore has finished or is waiting on the login's lock (the replay that touches it).
    await until("the restore to finish or wait on the login's lock", async () => settled || (await psql("select count(*) from pg_stat_activity where datname = 'postgres' and wait_event_type = 'Lock' and wait_event <> 'advisory'", "postgres")) !== "0", 30_000);
    await writer.query("commit");
    await restored;
  } finally {
    await writer.end();
    await psql(`drop database if exists ${other} with (force)`, "postgres");
    await psql(`drop role if exists "${login}"`, "postgres");
  }
}, 60_000);
