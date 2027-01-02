import { afterEach, expect } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, MIGRATION_FILE } from "../../src/store/index.ts";
import { dockerHost, exec, Paths } from "../../src/updater/index.ts";
import { emptyDb, migrationsDir } from "../harness.ts";
import { compose, pgTest } from "../gates.ts";

// A dump and its restore, on core/compose.dev.yaml's Postgres 18 (pg_dump, pg_restore).
const all = readdirSync(migrationsDir).filter((f) => MIGRATION_FILE.test(f)).sort();

const drops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const d of drops.splice(0)) await d();
});
async function built() {
  const db = await emptyDb();
  drops.push(() => db.drop());
  await migrate(db.store, migrationsDir);
  return db;
}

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

pgTest("a dump restored gives back the same schema, rows, ledger and database ACL", async () => {
  const db = await built();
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
