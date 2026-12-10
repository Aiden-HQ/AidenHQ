import { afterEach, expect } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BASELINE_MIGRATION } from "../../src/kinds/index.ts";
import { migrate, MIGRATION_FILE } from "../../src/store/index.ts";
import { dockerHost, exec, Paths } from "../../src/updater/index.ts";
import { emptyDb, migrationsDir } from "../harness.ts";
import { compose, devPgTest } from "./dev-pg.ts";

// ADR 0031: the baseline replaced the 103 migrations kept in test/fixtures/squashed-migrations. A database built from it is
// the one the old files built (pg_dump of the schema and of the rows), and an install the old files built takes the baseline
// in their place and goes on with the files after it. Runs on core/compose.dev.yaml's Postgres 18 for its pg_dump.
const squashed = new URL("../fixtures/squashed-migrations/", import.meta.url);
const probe = new URL("../restart/migrations-extra/", import.meta.url);
const later = readdirSync(migrationsDir).filter((f) => MIGRATION_FILE.test(f) && f !== BASELINE_MIGRATION);

/** One directory holding these directories' migration files (`only` keeps some of the first's). */
function dirOf(...from: { dir: URL; only?: string[] }[]): URL {
  const to = mkdtempSync(join(tmpdir(), "baseline-"));
  for (const { dir, only } of from) {
    for (const f of only ?? readdirSync(dir).filter((n) => MIGRATION_FILE.test(n))) copyFileSync(new URL(f, dir), join(to, f));
  }
  return pathToFileURL(`${to}/`);
}

const drops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const d of drops.splice(0)) await d();
});
async function built(...dirs: URL[]) {
  const db = await emptyDb();
  drops.push(() => db.drop());
  for (const dir of dirs) await migrate(db.store, dir);
  return db;
}

// The ledger differs by design; `\restrict` carries a random key per run; the engine queue's row has its creation time.
async function dumped(url: string, what: "--schema-only" | "--data-only"): Promise<string> {
  const r = await exec([...compose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-d", new URL(url).pathname.slice(1), what, "--exclude-table=core_meta.migrations"]);
  if (r.code !== 0) throw new Error(r.err);
  return r.out
    .replace(/^\\(un)?restrict .*$/gm, "")
    .replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?\+00/g, "<time>");
}
async function same(a: string, b: string) {
  for (const what of ["--schema-only", "--data-only"] as const) expect(await dumped(b, what)).toBe(await dumped(a, what));
  const acl = (url: string) => exec([...compose, "exec", "-T", "postgres", "psql", "-U", "postgres", "-tAc", `select datacl from pg_database where datname = '${new URL(url).pathname.slice(1)}'`]);
  expect((await acl(b)).out).toBe((await acl(a)).out);
}
const ledger = async (db: { store: { pool: { query(sql: string): Promise<{ rows: { name: string }[] }> } } }) =>
  (await db.store.pool.query("select name from core_meta.migrations order by name")).rows.map((r) => r.name);

devPgTest("the baseline builds the database the squashed migrations built", async () => {
  const old = await built(dirOf({ dir: squashed }, { dir: migrationsDir, only: later }));
  const fresh = await built(migrationsDir);
  await same(old.url, fresh.url);
}, 120_000);

// The updater's read of the installed schema: a ledger from before the baseline reads 0, so its update takes a dump.
const installedSchema = (url: string) =>
  dockerHost({
    paths: { ...Paths, dumps: tmpdir() },
    exec,
    compose,
    pg: { db: new URL(url).pathname.slice(1) },
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
    verifyRoute: async () => ({ ok: true }),
    exposeLocal: async () => undefined,
    selfReplace: async () => undefined,
  }).installedSchema();

devPgTest("an install the squashed migrations built takes the baseline in their place, then the files after it", async () => {
  const withProbe = dirOf({ dir: migrationsDir }, { dir: probe });
  const old = await built(squashed);
  expect(await installedSchema(old.url)).toBe(0);
  expect((await migrate(old.store, withProbe)).applied).toEqual(readdirSync(fileURLToPath(withProbe)).sort().filter((f) => f !== BASELINE_MIGRATION));
  expect(await ledger(old)).toEqual(readdirSync(fileURLToPath(withProbe)).sort());
  expect((await migrate(old.store, withProbe)).applied).toEqual([]);
  expect(await installedSchema(old.url)).toBe(readdirSync(fileURLToPath(withProbe)).length);
  await same((await built(withProbe)).url, old.url);
}, 120_000);

devPgTest("a ledger that is not exactly the squashed migrations is refused, and left as it was", async () => {
  const old = await built(squashed);
  const refused = /migrations from before the baseline are not the ones it replaces: update through core-2026\.12\.10\.1 first/;
  await old.store.pool.query("update core_meta.migrations set sha256 = 'x' where name = '0001_init.sql'");
  await expect(migrate(old.store, migrationsDir)).rejects.toThrow(refused);
  await old.store.pool.query("delete from core_meta.migrations where name = '0001_init.sql'");
  await expect(migrate(old.store, migrationsDir)).rejects.toThrow(refused);
  expect((await ledger(old)).length).toBe(102);
}, 120_000);
