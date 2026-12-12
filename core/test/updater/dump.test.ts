import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrationsDir } from "../../src/lifecycle/index.ts";
import { migrate, openStore } from "../../src/store/index.ts";
import { LOCAL_REPOS_FILE, LOCAL_REPOS_FOR, adopt, backupDirOf, dockerHost, dumpDigest, exec, generationIn, Paths, pairedLocalRepos, readRecord, restorableRoles, sha256File, sweep, type Exec, type Host } from "../../src/updater/index.ts";
import { compose, pgTest } from "../gates.ts";
import { until } from "../until.ts";
import { h, manifest } from "./world.ts";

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
  const store = openStore(urlOf(db), { role: "owner" });
  try {
    return (await migrate(store, migrationsDir(env))).applied;
  } finally {
    await store.close();
  }
};
const hostFor = (run: Exec = exec): Host & { restoreRoles(): Promise<void> } =>
  dockerHost({
    packages: async () => undefined,
    paths: { ...Paths, dumps },
    exec: run,
    compose,
    pg: { db },
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
    verifyRoute: async () => ({ ok: true }),

    selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0,
  });
/** The published generation, whole: its record names its dump and roles by digest. */
const published = async (dir = dumps) => {
  const g = generationIn(dir);
  if (!g?.name) throw new Error(`no generation is published in ${dir}`);
  const rec = readRecord(g);
  expect(rec?.sha256).toBe(await dumpDigest(g.dump));
  expect(rec?.roles).toBe(await sha256File(g.roles));
  return { ...g, name: g.name, sha256: rec?.sha256 ?? "" };
};
const gens = (dir = dumps) => readdirSync(dir).filter((f) => f.startsWith("gen-")).sort();
/** The tool container's argv runs this shell script. */
const runs = (argv: string[], text: string) => argv[0] === "docker" && argv[1] === "run" && argv.some((a) => a.includes(text));
const rows = () => psql("select string_agg(id::text, ',' order by id) from public.probe");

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

pgTest("a dump is a generation the pointer names only once it is whole; a dump cut short never replaces the good one", async () => {
  const good = hostFor();
  await good.dump();
  const first = await published();
  // A folder of per-table files, read back in parallel.
  expect(statSync(first.dump).isDirectory()).toBe(true);
  expect(readdirSync(first.dump)).toContain("toc.dat");
  expect(gens()).toEqual([first.name]);
  await psql("insert into public.probe values (3)");

  // The tool container killed once pg_dump has written its files (it is held there, then removed): the exit says so, its
  // generation is gone and the pointer still names the good one.
  const killed: Exec = async (argv, o) => {
    const at = argv.findIndex((a) => a.startsWith("pg_dump -Fd"));
    if (argv[0] !== "docker" || at < 0) return exec(argv, o);
    const name = argv[argv.indexOf("--name") + 1] ?? "";
    const held = argv.with(at, `${argv[at]} && touch /gen/held && sleep 600`);
    const p = exec(held, o);
    await until("pg_dump to write its files", async () => gens().some((g) => g !== first.name && existsSync(join(dumps, g, "held"))), 60_000);
    expect((await exec(["docker", "rm", "-f", name])).code).toBe(0);
    return p;
  };
  await expect(hostFor(killed).dump()).rejects.toThrow("pg_dump failed");
  expect(gens()).toEqual([first.name]);
  expect((await published()).sha256).toBe(first.sha256);

  // An updater killed outright mid-dump leaves its generation behind, unnamed: readers never see it, and the next dump removes it.
  mkdirSync(join(dumps, "gen-20261212T000000Z-deadbeef", "db"), { recursive: true });
  writeFileSync(join(dumps, "gen-20261212T000000Z-deadbeef", "db", "toc.dat"), "half a dump");
  expect(generationIn(dumps)?.name).toBe(first.name);
  await good.restoreDump();
  expect(await rows()).toBe("1,2");
  await psql("insert into public.probe values (3)");
  await good.dump();
  const second = await published();
  expect(second.name).not.toBe(first.name);
  expect(second.sha256).not.toBe(first.sha256);
  // The replaced generation and the one cut short are gone: only what a restore uses is kept.
  expect(gens()).toEqual([second.name]);
}, 120_000);

pgTest("a fresh install's empty database dumps and restores: its table of contents lists no entry to decode", async () => {
  // A fresh install dumps before its first migration, when the database holds nothing `pg_restore -l` lists.
  await psql(`drop database ${db} with (force)`, "postgres");
  await psql(`create database ${db}`, "postgres");
  const host = hostFor();
  await host.dump();
  await published();
  // A table made after the dump: the restore brings back the empty database without it.
  await psql("create table public.probe (id int primary key)");
  await host.restoreDump();
  expect(await psql("select count(*) from pg_class where relnamespace = 'public'::regnamespace")).toBe("0");
}, 60_000);

pgTest("a pointer to a missing generation fails loudly, never falling back", async () => {
  await hostFor().dump();
  const g = await published();
  rmSync(join(dumps, g.name), { recursive: true });
  expect(() => generationIn(dumps)).toThrow("has no dump");
  await expect(hostFor().restoreDump()).rejects.toThrow("has no dump");
  expect(await rows()).toBe("1,2");
}, 60_000);

pgTest("a dump whose files changed after its record is refused before the database is dropped", async () => {
  const host = hostFor();
  await host.dump();
  const g = await published();
  await psql("insert into public.probe values (3)");
  const data = readdirSync(g.dump).find((f) => f.endsWith(".dat.zst")) ?? "";
  writeFileSync(join(g.dump, data), "tampered");
  await expect(host.restoreDump()).rejects.toThrow("not the one its release record was written for");
  expect(await rows()).toBe("1,2,3");
}, 60_000);

pgTest("an older single-file (-Fc) dump with its record is still restored, and the next dump replaces it with a generation", async () => {
  // The layout every earlier updater wrote: the dump, its roles and its record side by side.
  const file = join(dumps, "pre-upgrade.dump");
  expect((await exec([...compose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-Fc", "-Z", "zstd:1", "-C", db], { stdoutFile: file })).code).toBe(0);
  writeFileSync(join(dumps, "pre-upgrade.roles.sql"), "");
  writeFileSync(join(dumps, "pre-upgrade.dump.release"), `${JSON.stringify({ from: null, sha256: await sha256File(file), roles: await sha256File(join(dumps, "pre-upgrade.roles.sql")) })}\n`);
  await psql("delete from public.probe where id = 2");
  const host = hostFor();
  await host.restoreDump();
  expect(await rows()).toBe("1,2");
  // An older backup folder restores the same way, and is adopted here as this folder's generation.
  const backup = mkdtempSync(join(tmpdir(), "ahq-old-backup-"));
  for (const f of ["pre-upgrade.dump", "pre-upgrade.roles.sql", "pre-upgrade.dump.release"]) cpSync(join(dumps, f), join(backup, f));
  await psql("delete from public.probe where id = 1");
  await host.restoreDump({ from: backup });
  expect(await rows()).toBe("1,2");
  const into = mkdtempSync(join(tmpdir(), "ahq-adopted-"));
  adopt(into, generationIn(backup) ?? (undefined as never));
  expect((await published(into)).sha256).toBe(await sha256File(file));
  rmSync(backup, { recursive: true });
  rmSync(into, { recursive: true });
  // The first new dump publishes a generation; the older files go with the generation it replaced.
  await host.dump();
  await published();
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(dumps, "pre-upgrade.dump.release"))).toBe(false);
  expect(existsSync(join(dumps, "pre-upgrade.roles.sql"))).toBe(false);
}, 90_000);

pgTest("a backup copied to another folder restores onto a cluster that lost the database and its logins, then is kept as that folder's dump", async () => {
  const login = `mod_t_b_${db.slice(-6)}`;
  await psql(`create role "${login}" login password 'pw'`, "postgres");
  await psql(`grant select on public.probe to "${login}"`);
  try {
    const host = hostFor();
    await host.dump();
    // The backup as the owner carries it off the server: a copy of the dumps folder (the pointer and the generation it names).
    const backup = mkdtempSync(join(tmpdir(), "ahq-backup-"));
    cpSync(dumps, backup, { recursive: true });
    // The new server: no such database, no such login, and a dumps folder of its own with nothing in it.
    await psql(`drop database ${db} with (force)`, "postgres");
    await psql(`drop role "${login}"`, "postgres");
    const fresh = mkdtempSync(join(tmpdir(), "ahq-new-dumps-"));
    const onNew = dockerHost({
      paths: { ...Paths, dumps: fresh },
      exec,
      compose,
      pg: { db },
      state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
      verifyRoute: async () => ({ ok: true }),
      selfReplace: async () => undefined, packages: async () => undefined, drain: async () => undefined, busy: async () => 0,
    });
    await onNew.restoreDump({ from: backup });
    expect(await rows()).toBe("1,2");
    expect(await psql(`select has_table_privilege('${login}', 'public.probe', 'select')`)).toBe("t");
    // Kept for this server's own rollback: the backup's generation, published here, restores the same database.
    adopt(fresh, generationIn(backup) ?? (undefined as never));
    const kept = await published(fresh);
    expect(kept.sha256).toBe((await published(backup)).sha256);
    await psql("delete from public.probe");
    await onNew.restoreDump();
    expect(await rows()).toBe("1,2");
    rmSync(backup, { recursive: true });
    rmSync(fresh, { recursive: true });
  } finally {
    await psql(`drop owned by "${login}"`).catch(() => undefined);
    await psql(`drop role if exists "${login}"`, "postgres");
  }
}, 120_000);

pgTest("roles of other databases changing mid-dump do not restart it", async () => {
  // Another database's owner and grants live in the cluster-wide pg_shdepend rows: churning them on every pg_dump must not count.
  const made: string[] = [];
  const churn: Exec = async (argv, o) => {
    if (!runs(argv, "pg_dump -Fd")) return exec(argv, o);
    const name = `${db}_o${made.length}`;
    made.push(name);
    await psql(`create role ${name} login`, "postgres");
    await psql(`create database ${name} owner ${name}`, "postgres");
    return exec(argv, o);
  };
  try {
    await hostFor(churn).dump();
    await published();
    expect(made).toHaveLength(1);
  } finally {
    for (const name of made) {
      await psql(`drop database if exists ${name} with (force)`, "postgres");
      await psql(`drop role if exists ${name}`, "postgres");
    }
  }
}, 60_000);

pgTest("a dump that does not decode with pg_restore is never published", async () => {
  const unreadable: Exec = async (argv, o) => (runs(argv, "pg_restore -l /db") ? { code: 1, out: "", err: "not a dump" } : exec(argv, o));
  await expect(hostFor(unreadable).dump()).rejects.toThrow("decoding the dump with pg_restore");
  expect(generationIn(dumps)).toBeNull();
  expect(gens()).toEqual([]);
}, 60_000);

pgTest("the decode reads every data file: a corrupt one fails it", async () => {
  // The dump is corrupted between pg_dump and the decode.
  const corrupt: Exec = async (argv, o) => {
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

pgTest("restore undoes a migration", async () => {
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

pgTest("a table never migrated reads as schema 0", async () => {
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
    while (!settled && (await psql("select count(*) from pg_stat_activity where datname = 'postgres' and wait_event_type = 'Lock'", "postgres")) === "0") await Bun.sleep(20);
    await writer.query("commit");
    await restored;
  } finally {
    await writer.end();
    await psql(`drop database if exists ${other} with (force)`, "postgres");
    await psql(`drop role if exists "${login}"`, "postgres");
  }
}, 60_000);

test("files of the older layout written after the pointer (an updater from before generations) are the dump, and the sweep keeps them", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-layouts-"));
  const gen = "gen-20261212T000000Z-00000001";
  mkdirSync(join(dir, gen, "db"), { recursive: true });
  writeFileSync(join(dir, gen, "db", "toc.dat"), "x");
  writeFileSync(join(dir, "current"), `${gen}\n`);
  const at = (f: string, s: number) => utimesSync(join(dir, f), s, s);
  at("current", 1_000);
  // Left over from before the pointer (a dump killed between its pointer and its sweep): the generation is the dump.
  writeFileSync(join(dir, "pre-upgrade.dump"), "old");
  at("pre-upgrade.dump", 900);
  expect(generationIn(dir)?.name).toBe(gen);
  // Written after it by an older updater: those files are the dump, and the sweep drops the stale pointer and generation.
  at("pre-upgrade.dump", 1_100);
  expect(generationIn(dir)?.name).toBeNull();
  sweep(dir);
  expect(readdirSync(dir).sort()).toEqual(["pre-upgrade.dump"]);
  rmSync(dir, { recursive: true });
});

test("an adopted backup records the manifest this server runs it on: a rebuilt dev build's own image ids", () => {
  const backup = mkdtempSync(join(tmpdir(), "ahq-backup-"));
  const gen = "gen-20261212T000000Z-00000002";
  mkdirSync(join(backup, gen, "db"), { recursive: true });
  writeFileSync(join(backup, gen, "db", "toc.dat"), "x");
  writeFileSync(join(backup, gen, "roles.sql"), "");
  const old = manifest({ release: `dev-${h("a", 12)}`, kernel: h("a", 40), base: "core-2026.12.13" });
  writeFileSync(join(backup, gen, "release.json"), JSON.stringify({ from: old, sha256: h("9"), roles: h("8"), key: "k" }));
  writeFileSync(join(backup, "current"), `${gen}\n`);
  const here = { ...old, images: { ...old.images, aidenhq: `ghcr.io/aiden-hq/aidenhq@sha256:${h("7")}` } };
  const into = mkdtempSync(join(tmpdir(), "ahq-adopted-"));
  const g = adopt(into, generationIn(backup) ?? (undefined as never), here);
  expect(readRecord(g)).toEqual({ from: here, sha256: h("9"), roles: h("8"), key: "k" });
  for (const d of [backup, into]) rmSync(d, { recursive: true });
});

pgTest("a backup is its own folder: an update's dump and migration never touch it, it restores whole, and a failed backup keeps the last good one", async () => {
  const host = hostFor();
  const backup = backupDirOf(dumps);
  // The repository archive and its pairing line go into the backup's generation before it is published.
  const withRepos = async (gen: string, sha256: string) => {
    writeFileSync(join(gen, LOCAL_REPOS_FILE), "the repositories");
    writeFileSync(join(gen, LOCAL_REPOS_FOR), `${sha256} ${await sha256File(join(gen, LOCAL_REPOS_FILE))}\n`);
  };
  const before = await host.installedSchema();
  await host.dump(undefined, { into: backup, add: withRepos });
  const made = await published(backup);
  // An update with a migration: its own dump, then the migration, then more writes.
  await psql("insert into public.probe values (3)");
  await host.dump();
  expect(await migrateWith({ AIDENHQ_MIGRATIONS_EXTRA: extra })).toEqual(["0100_upgrade_probe.sql"]);
  await psql("insert into public.probe values (4)");
  expect((await published(backup)).name).toBe(made.name);
  // The backup is still whole and paired, and restores the database as it was when it was taken.
  const g = generationIn(backup) ?? (undefined as never);
  const rec = readRecord(g) ?? (undefined as never);
  expect(await pairedLocalRepos(backup, g, rec)).toBe(join(dirname(g.dump), LOCAL_REPOS_FILE));
  await host.restoreDump({ from: backup });
  expect(await rows()).toBe("1,2");
  expect(await host.installedSchema()).toBe(before);
  // A backup that fails partway (here its archive) publishes nothing and keeps the last good one.
  await expect(host.dump(undefined, { into: backup, add: async () => { throw new Error("archiving failed"); } })).rejects.toThrow("archiving failed");
  expect(gens(backup)).toEqual([made.name]);
  expect(await pairedLocalRepos(backup, g, rec)).not.toBeNull();
  // An archive from another dump is refused.
  writeFileSync(join(dirname(g.dump), LOCAL_REPOS_FOR), `${"0".repeat(64)} x\n`);
  await expect(pairedLocalRepos(backup, g, rec)).rejects.toThrow("was not made with this dump");
}, 120_000);
