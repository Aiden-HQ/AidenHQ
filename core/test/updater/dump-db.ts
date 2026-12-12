import { afterAll, afterEach, beforeEach, expect } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrationsDir } from "../../src/lifecycle/index.ts";
import { migrate, openStore } from "../../src/store/index.ts";
import { LOCAL_REPOS_FILE, LOCAL_REPOS_FOR, adopt, backupDirOf, dockerHost, dumpDigest, exec, generationIn, Paths, pairedLocalRepos, readRecord, restorableRoles, sha256File, sweep, type Exec, type Host } from "../../src/updater/index.ts";
import { compose } from "../gates.ts";

// Real Postgres 18 from core/compose.dev.yaml (CI job core-pg): the updater's dump and restore run inside the container.
// CORE_PG_COMPOSE and CORE_PG_PROJECT point it at a private copy (its own project and port) so a local run never shares the
// shared `core` project; CI uses the defaults.
export const extra = fileURLToPath(new URL("../restart/migrations-extra/", import.meta.url));
const adminUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54318/postgres";

export let db = "";
export let dumps = "";
export const psql = async (sql: string, on = db) => {
  const r = await exec([...compose, "exec", "-T", "postgres", "psql", "-U", "postgres", "-d", on, "-tAc", sql]);
  if (r.code !== 0) throw new Error(r.err);
  return r.out.trim();
};
export const urlOf = (name: string) => {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
};
export const migrateWith = async (env: Record<string, string>) => {
  const store = openStore(urlOf(db), { role: "owner" });
  try {
    return (await migrate(store, migrationsDir(env))).applied;
  } finally {
    await store.close();
  }
};
// The dump files of this suite run side by side on one cluster, and a roles replay (`psql` fed the roles file) alters cluster-wide roles:
// two at once fail with "tuple concurrently updated". Each replay holds one advisory lock (in the `postgres` database, which every file reaches).
const ROLES_LOCK = 7_141_001;
export const serialised = (run: Exec): Exec => async (argv, o) => {
  if (!o?.stdinFile) return run(argv, o);
  const lock = new pg.Client({ connectionString: urlOf("postgres") });
  await lock.connect();
  try {
    await lock.query("select pg_advisory_lock($1)", [ROLES_LOCK]);
    return await run(argv, o);
  } finally {
    await lock.end();
  }
};
export const hostFor = (run: Exec = exec): Host & { restoreRoles(): Promise<void> } =>
  dockerHost({
    packages: async () => undefined,
    paths: { ...Paths, dumps },
    exec: serialised(run),
    compose,
    pg: { db },
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
    verifyRoute: async () => ({ ok: true }),

    selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0,
  });
/** The published generation, whole: its record names its dump and roles by digest. */
export const published = async (dir = dumps) => {
  const g = generationIn(dir);
  if (!g?.name) throw new Error(`no generation is published in ${dir}`);
  const rec = readRecord(g);
  expect(rec?.sha256).toBe(await dumpDigest(g.dump));
  expect(rec?.roles).toBe(await sha256File(g.roles));
  return { ...g, name: g.name, sha256: rec?.sha256 ?? "" };
};
export const gens = (dir = dumps) => readdirSync(dir).filter((f) => f.startsWith("gen-")).sort();
/** The tool container's argv runs this shell script. */
export const runs = (argv: string[], text: string) => argv[0] === "docker" && argv[1] === "run" && argv.some((a) => a.includes(text));
export const rows = () => psql("select string_agg(id::text, ',' order by id) from public.probe");

// The migrated database with its probe table is built once and each test copies it (`create database ... template`): a copy costs
// a tenth of a migration.
let template: string | undefined;
const templateDb = async () => {
  if (template) return template;
  const name = `dump_tpl_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
  await psql(`create database ${name}`, "postgres");
  db = name;
  await migrateWith({});
  await psql("create table public.probe (id int primary key); insert into public.probe values (1), (2)");
  return (template = name);
};
/** Registers the file's hooks: each test gets its own database (a copy of the template) and its own dumps folder. */
export function useDumpDatabase() {
  beforeEach(async () => {
    const tpl = await templateDb();
    db = `dump_t_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
    dumps = mkdtempSync(join(tmpdir(), "ahq-dumps-"));
    await psql(`create database ${db} template ${tpl}`, "postgres");
    // A template copy keeps no database ACL: the baseline's revocation is applied again (only this database's own logins may connect).
    await psql(`revoke connect on database ${db} from public`, "postgres");
  });
  afterEach(async () => {
    await psql(`drop database if exists ${db} with (force)`, "postgres");
  });
  afterAll(async () => {
    if (template) await psql(`drop database if exists ${template} with (force)`, "postgres");
  });
}
