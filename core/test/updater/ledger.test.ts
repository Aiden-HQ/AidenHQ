import { afterEach, expect } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BASELINE_MIGRATION } from "../../src/kinds/index.ts";
import { migrate, MIGRATION_FILE } from "../../src/store/index.ts";
import { dockerHost, exec, Paths } from "../../src/updater/index.ts";
import { emptyDb, migrationsDir } from "../harness.ts";
import { compose, devPgTest } from "./dev-pg.ts";

// The migration ledger across releases, on core/compose.dev.yaml's Postgres 18 (pg_dump, pg_restore). Every release since
// core-2026.12.10.23 has `min_from` core-2026.12.10.22, the stop that holds the baseline (ADR 0031), so an install the updater
// can reach carries 10.22's ledger or a later one.
const all = readdirSync(migrationsDir).filter((f) => MIGRATION_FILE.test(f)).sort();
// The ledger core-2026.12.10.22 shipped (its manifest's `schema` is 27), by name and sha256: every file is still here, unedited.
const shipped1022 = new Map<string, string>([
  ["0000_baseline.sql", "a623350e64f5a8adbd66b667f8ac950270c399fbd3db11b7356eb094482321fa"],
  ["202612100455_hot_path_indexes.sql", "c52760843d737bb1e55d37b02bde495f60ff6f4131b1918cfbca106c2851fd39"],
  ["202612100637_normalize_github_issue_repo.sql", "d237cf44f90957d93a0837ab15a44aea01f7aa7b130e9957a509a88c15e77d86"],
  ["202612100715_incidents.sql", "b62adbf95ce0a3e112becd642072d5cdb87365ac15b42f033e241ecbb495a7d5"],
  ["202612100859_sandbox_fault_stop.sql", "87dfdffb58c262fafdc0e7e92234e35cd6fa3957d08e95ade8cb7907555759a6"],
  ["202612100906_work_lifecycle.sql", "9e77a89498961be656fea12b0bd8a6bd41a7eac0cb9c623a0b666796020dd09c"],
  ["202612101200_app_role_limits.sql", "ca7c1a120a32d78dbc49e89c1d8ff7b1db051e35885b5d87f1f24266ee096f74"],
  ["202612101200_subscription_on_behind.sql", "a953970e91009cfc00ddbb30f4f4507dc055ba131e781a825006773ab66af93f"],
  ["202612101210_b_events_sources.sql", "59db8a39055248a3ff832b4d13782bda1fd11d02eda76193619ae19d5229bfd3"],
  ["202612101210_board_search.sql", "cde137fc4d941648876da8ba82be662cee0b23e0c20844d9d2238fcbea586647"],
  ["202612101210_updater_retention.sql", "435bda779966a287a64cba27b6496a96b2b64b06b5d288df142bab5c32cf1b13"],
  ["202612101230_modules_churn_pr_index.sql", "0600c649ba23cae40f5e5132abddd77c28438640036cd0e96fac4cad1bd5008f"],
  ["202612101230_sandboxes_answers_texts.sql", "82c76671cad4c04548dbd73d0c1b597060ec06c356c8da7926f6d54660a98c10"],
  ["202612101400_b2_direct_polls.sql", "da39a83412ad9343636e375fe908ec3a744417c4c371e878277717855e453b47"],
  ["202612101400_events_keys.sql", "657f2e25d7ca255c1fb5223d21a300dc6698e56828de8acdb77e51fb5356beaa"],
  ["202612101410_h_sweep_live_until.sql", "4bf8452e870a4ed47c85e9a2e418f7b55115eca85919828f3a0dd575ad8fa106"],
  ["202612101415_routine_standing.sql", "89bf3fa78f787d4059e3b548ba026ac9ccc32809ced2a250e9d927d3a6418cfa"],
  ["202612101500_a_coverage.sql", "2d2ca1a8d330c916c2717387276c6abf048f84997bead3ac3c60e582868c1455"],
  ["202612101500_fact_waits.sql", "b468cf36892c78326f4b997a3d111a85148e194f3fedfad485f155fa191148c7"],
  ["202612101500_spend_call_record.sql", "91a67e6d5bc641121912ea340060d7cf9bfc1692e788324bac5a86738c2557e3"],
  ["202612101600_write_ops.sql", "1a6aca13c70186d6468e68de45d971c8d3f52ed25105f2df9fdc19b0c7ac917c"],
  ["202612101725_baseline_cursor.sql", "0c1ab6f1e3af6fd4d9d20535295a1de50424d94535c65dd6687a9dbbe0b91f98"],
  ["202612101900_task_filings.sql", "d19a4a119cdca8dfa4ee29b4ae8deda50dfa68e03cb8ddb23808eabdddb6fe0a"],
  ["202612101930_google_docs_account.sql", "593b637c104a6ce2830c5222330b3dc4f35e99e636a125d42fb3d2e9bdb1ba68"],
  ["202612101930_unarmed_work.sql", "ffce8cb4defbba74326c3d6ca7924f80a7b1ca1a1393bc7c4041309cb67682e5"],
  ["202612101940_catalog_lock.sql", "98e1810bc9d328d6ade8fbb7caa5025587ebd854b465e7d3ad6a3883088a0dec"],
  ["202612101950_history_all.sql", "233f68d72277ecc316b2b121485d51b34d5fa40ace4cd20bc0b6db9b39bb08b5"],
]);
const at1022 = [...shipped1022.keys()];
const after1022 = all.filter((f) => !shipped1022.has(f));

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
    paths: { ...Paths, dumps: mkdtempSync(join(tmpdir(), "ledger-dumps-")) },
    exec,
    compose,
    pg: { db },
    state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }),
    verifyRoute: async () => ({ ok: true }),
    selfReplace: async () => undefined,
  });

devPgTest("an install on core-2026.12.10.22 takes the files after it and ends where a fresh install does", async () => {
  const old = await built(dirOf(at1022));
  expect(new Map((await ledger(old)).map((r) => [r.name, r.sha256]))).toEqual(shipped1022);
  const host = hostOn(nameOf(old.url));
  expect(await host.installedSchema()).toBe(27);
  expect((await migrate(old.store, migrationsDir)).applied).toEqual(after1022);
  expect((await ledger(old)).map((r) => r.name)).toEqual(all);
  expect(await host.installedSchema()).toBe(all.length);
  expect((await migrate(old.store, migrationsDir)).applied).toEqual([]);
  const fresh = await built(migrationsDir);
  expect(await snapshot(nameOf(old.url))).toEqual(await snapshot(nameOf(fresh.url)));
}, 120_000);

devPgTest("a dump restored gives back the same schema, rows, ledger and database ACL", async () => {
  const db = await built(migrationsDir);
  const name = nameOf(db.url);
  const host = hostOn(name);
  const before = await snapshot(name);
  await host.dump();
  await psql(name, "create table public.after_dump (id int)");
  // Cluster roles stay: dump.test.ts covers their replay, and two replays at once on the shared cluster collide.
  await host.restoreDump({ roles: false });
  expect(await snapshot(name)).toEqual(before);
  expect(await host.installedSchema()).toBe(all.length);
}, 120_000);

devPgTest("a ledger without the baseline reads as schema 0, is refused with the release to update through, and is left as it was", async () => {
  const db = await built(dirOf(at1022));
  await db.store.pool.query("delete from core_meta.migrations");
  await db.store.pool.query("insert into core_meta.migrations (name, sha256) values ('0001_init.sql', 'x'), ('0096_last.sql', 'y')");
  const was = await ledger(db);
  expect(await hostOn(nameOf(db.url)).installedSchema()).toBe(0);
  await expect(migrate(db.store, migrationsDir)).rejects.toThrow(/from before the baseline: update through core-2026\.12\.10\.22 first/);
  expect(await ledger(db)).toEqual(was);
}, 120_000);
