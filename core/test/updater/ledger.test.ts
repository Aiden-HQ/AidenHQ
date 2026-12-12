import { afterEach, expect } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BASELINE_MIGRATION } from "../../src/kinds/index.ts";
import { migrate, MIGRATION_FILE } from "../../src/store/index.ts";
import { dockerHost, exec, Paths } from "../../src/updater/index.ts";
import { emptyDb, migrationsDir } from "../harness.ts";
import { compose, pgTest } from "../gates.ts";

// The migration ledger across releases, on core/compose.dev.yaml's Postgres 18 (pg_dump, pg_restore). Every release since
// core-2026.12.10.23 has `min_from` core-2026.12.10.22, the stop that holds the baseline (ADR 0031), so an install the updater
// can reach carries 10.22's ledger or a later one.
const all = readdirSync(migrationsDir).filter((f) => MIGRATION_FILE.test(f)).sort();
// The ledger core-2026.12.10.22 shipped (its manifest's `schema` is 27, the last file 202612101950_history_all.sql): its
// `name sha256\n` lines in name order hash to `ledger1022`, so an edited file or a later one sorting below fails loudly.
const at1022 = all.filter((f) => f <= "202612101950_history_all.sql");
const ledger1022 = "5a66b407267cfe09a627257298222d5f3cc986a3f8bada0513e41ce6c5485697";
const after1022 = all.filter((f) => !at1022.includes(f));

function dirOf(files: string[]): URL {
  const to = mkdtempSync(join(tmpdir(), "ledger-"));
  for (const f of files) copyFileSync(new URL(f, migrationsDir), join(to, f));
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
async function snapshot(db: string) {
  const dump = async (what: string) => {
    const r = await exec([...compose, "exec", "-T", "postgres", "pg_dump", "-U", "postgres", "-d", db, what]);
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

pgTest("an install on core-2026.12.10.22 takes the files after it and ends where a fresh install does", async () => {
  const old = await built(dirOf(at1022));
  const lines = (await ledger(old)).map((r) => `${r.name} ${r.sha256}\n`).sort().join("");
  expect(createHash("sha256").update(lines).digest("hex")).toBe(ledger1022);
  const host = hostOn(nameOf(old.url));
  expect(await host.installedSchema()).toBe(27);
  expect((await migrate(old.store, migrationsDir)).applied).toEqual(after1022);
  expect((await ledger(old)).map((r) => r.name)).toEqual(all);
  expect(await host.installedSchema()).toBe(all.length);
  expect((await migrate(old.store, migrationsDir)).applied).toEqual([]);
  const fresh = await built(migrationsDir);
  expect(await snapshot(nameOf(old.url))).toEqual(await snapshot(nameOf(fresh.url)));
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

pgTest("a ledger without the baseline reads as schema 0, is refused with the release to update through, and is left as it was", async () => {
  const db = await built(dirOf(at1022));
  await db.store.pool.query("delete from core_meta.migrations");
  await db.store.pool.query("insert into core_meta.migrations (name, sha256) values ('0001_init.sql', 'x'), ('0096_last.sql', 'y')");
  const was = await ledger(db);
  expect(await hostOn(nameOf(db.url)).installedSchema()).toBe(0);
  await expect(migrate(db.store, migrationsDir)).rejects.toThrow(/from before the baseline: update through core-2026\.12\.10\.22 first/);
  expect(await ledger(db)).toEqual(was);
}, 120_000);
