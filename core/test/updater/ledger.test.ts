import { afterEach, expect } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BASELINE_MIGRATION } from "../../src/kinds/index.ts";
import { migrate, MIGRATION_FILE } from "../../src/store/index.ts";
import { dockerHost, exec, Paths } from "../../src/updater/index.ts";
import { emptyDb, migrationsDir } from "../harness.ts";
import { compose, pgTest } from "../gates.ts";

// The migration ledger across releases, on core/compose.dev.yaml's Postgres 18 (pg_dump, pg_restore). The baseline replaced the
// files a stop release packaged (ADR 0036), kept in test/fixtures/squashed-migrations as that stop's chain: an install the
// updater can reach carries that ledger, or a later one.
const all = readdirSync(migrationsDir).filter((f) => MIGRATION_FILE.test(f)).sort();
const squashed = new URL("../fixtures/squashed-migrations/", import.meta.url);
const old = readdirSync(squashed).filter((f) => MIGRATION_FILE.test(f)).sort();
const after = all.filter((f) => f !== BASELINE_MIGRATION);

function dirOf(...from: { dir: URL; files: string[] }[]): URL {
  const to = mkdtempSync(join(tmpdir(), "ledger-"));
  for (const { dir, files } of from) for (const f of files) copyFileSync(new URL(f, dir), join(to, f));
  return pathToFileURL(`${to}/`);
}

const drops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const d of drops.splice(0)) await d();
});
async function built(dir: URL) {
  const db = await emptyDb();
  drops.push(() => db.drop());
  await migrate(db.store, dir);
  return db;
}
const ledger = async (db: Awaited<ReturnType<typeof emptyDb>>) =>
  (await db.store.pool.query<{ name: string; sha256: string }>("select name, sha256 from core_meta.migrations order by name")).rows;

const nameOf = (url: string) => new URL(url).pathname.slice(1);
const psql = async (db: string, sql: string) => {
  const r = await exec([...compose, "exec", "-T", "postgres", "psql", "-U", "postgres", "-d", db, "-tAc", sql]);
  if (r.code !== 0) throw new Error(r.err);
  return r.out.trim();
};
// The schema, the rows (times masked: the ledger's `applied_at`, the engine queue's creation) and the database's ACL as a set.
async function snapshot(db: string, o: { ledger?: false } = {}) {
  const dump = async (what: string) => {
    const r = await exec([...compose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-d", db, what, ...(o.ledger === false ? ["--exclude-table-data=core_meta.migrations"] : [])]);
    if (r.code !== 0) throw new Error(r.err);
    return r.out.replace(/^\\(un)?restrict .*$/gm, "").replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?\+00/g, "<time>");
  };
  return { schema: await dump("--schema-only"), data: await dump("--data-only"), acl: await psql("postgres", `select array_agg(a::text order by a::text) from pg_database, unnest(datacl) a where datname = '${db}'`) };
}

const hostOn = (db: string) =>
  dockerHost({
    packages: async () => undefined,
    paths: { ...Paths, dumps: mkdtempSync(join(tmpdir(), "ledger-dumps-")) },
    exec,
    compose,
    pg: { db },
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
    verifyRoute: async () => ({ ok: true }),
    selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0,
  });

pgTest("the baseline builds the database the squashed files and the files after them built", async () => {
  const chain = await built(dirOf({ dir: squashed, files: old }, { dir: migrationsDir, files: after }));
  const fresh = await built(migrationsDir);
  // The ledgers differ by design: the chain's names the squashed files.
  expect(await snapshot(nameOf(chain.url), { ledger: false })).toEqual(await snapshot(nameOf(fresh.url), { ledger: false }));
}, 120_000);

// The safety fact: the baseline is recorded in place of the squashed files, never applied over the schema they built.
pgTest("an install on the squashed stop takes the baseline in their place, then the files after it, and ends where a fresh install does", async () => {
  const db = await built(dirOf({ dir: squashed, files: old }));
  const host = hostOn(nameOf(db.url));
  // Its ledger lacks the baseline: it reads as schema 0, so the update onto the squash takes a dump.
  expect(await host.installedSchema()).toBe(0);
  expect((await migrate(db.store, migrationsDir)).applied).toEqual(after);
  expect((await ledger(db)).map((r) => r.name)).toEqual(all);
  expect(await host.installedSchema()).toBe(all.length);
  expect((await migrate(db.store, migrationsDir)).applied).toEqual([]);
  const fresh = await built(migrationsDir);
  expect(await snapshot(nameOf(db.url))).toEqual(await snapshot(nameOf(fresh.url)));
}, 120_000);

pgTest("a dump restored gives back the same schema, rows, ledger and database ACL", async () => {
  const db = await built(migrationsDir);
  const name = nameOf(db.url);
  const host = hostOn(name);
  const before = await snapshot(name);
  await host.dump();
  await psql(name, "create table public.after_dump (id int)");
  // Cluster roles stay: dump-roles.test.ts covers their replay, and two replays at once on the shared cluster collide.
  await host.restoreDump({ roles: false });
  expect(await snapshot(name)).toEqual(before);
  expect(await host.installedSchema()).toBe(all.length);
}, 120_000);

pgTest("a ledger that is not the squashed stop's reads as schema 0, is refused with the release to update through, and is left as it was", async () => {
  const db = await built(dirOf({ dir: squashed, files: old.slice(0, -1) }));
  const was = await ledger(db);
  expect(await hostOn(nameOf(db.url)).installedSchema()).toBe(0);
  await expect(migrate(db.store, migrationsDir)).rejects.toThrow(/from before the baseline: update through core-\S+ first/);
  expect(await ledger(db)).toEqual(was);
}, 120_000);
