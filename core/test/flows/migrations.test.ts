import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BASELINE_MIGRATION } from "../../src/kinds/index.ts";
import { migrate, MIGRATION_FILE } from "../../src/store/index.ts";
import { emptyDb, migrationsDir } from "../harness.ts";

// Two open PRs that each took the next free number passed on their own and broke main once both merged (0079 and 0094 did).
// A UTC timestamp prefix cannot collide. The baseline (ADR 0042) is the one numbered file and sorts before every other.
const files = readdirSync(new URL("../../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();

test("the baseline is the first and only numbered migration", () => {
  expect(files[0]).toBe(BASELINE_MIGRATION);
  expect(files.filter((f) => /^\d{4}_/.test(f))).toEqual([BASELINE_MIGRATION]);
});

test("every other migration is YYYYMMDDHHMM_name.sql with a real UTC minute", () => {
  const bad = files.filter((f) => {
    if (f === BASELINE_MIGRATION) return false;
    if (!/^\d{12}_[a-z0-9_]+\.sql$/.test(f)) return true;
    const t = new Date(Date.UTC(+f.slice(0, 4), +f.slice(4, 6) - 1, +f.slice(6, 8), +f.slice(8, 10), +f.slice(10, 12)));
    return t.toISOString().slice(0, 16).replace(/\D/g, "") !== f.slice(0, 12);
  });
  expect(bad).toEqual([]);
});

// A squash (ADR 0042) on a made-up chain: the old files `a` and `b` squash into a baseline whose first line names their ledger, and
// `c` comes after it. A host the old files built takes the baseline in their place, never runs it, and goes on.
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const A = "create table public.sq_a (id int primary key);";
const B = "alter table public.sq_a add column note text;";
const C = "create table public.sq_c (id int primary key);";
const oldChain = { "202601010000_a.sql": A, "202601010100_b.sql": B };
const ledgerOf = (files: Record<string, string>) => sha(Object.keys(files).sort().map((n) => `${n} ${sha(files[n]!)}\n`).join(""));
const squashed = (ledger: string) => `-- replaces: ${ledger} through core-2099.1.1\ncreate table public.sq_a (id int primary key, note text);\n`;
function dirOf(files: Record<string, string>): URL {
  const to = mkdtempSync(join(tmpdir(), "squash-"));
  for (const [n, sql] of Object.entries(files)) writeFileSync(join(to, n), sql);
  return pathToFileURL(`${to}/`);
}
const newChain = { [BASELINE_MIGRATION]: squashed(ledgerOf(oldChain)), "202601010200_c.sql": C };
const drops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const d of drops.splice(0)) await d();
});
async function built(files: Record<string, string>) {
  const db = await emptyDb();
  drops.push(() => db.drop());
  await migrate(db.store, dirOf(files));
  return db;
}
const ledger = async (db: Awaited<ReturnType<typeof emptyDb>>) => (await db.store.pool.query<{ name: string; sha256: string }>("select name, sha256 from core_meta.migrations order by name")).rows;

test("a host the squashed files built gets the baseline recorded, not applied, then the files after it", async () => {
  const db = await built(oldChain);
  // The baseline's table exists already: applying the baseline would fail.
  expect((await migrate(db.store, dirOf(newChain))).applied).toEqual(["202601010200_c.sql"]);
  expect(await ledger(db)).toEqual([
    { name: BASELINE_MIGRATION, sha256: sha(newChain[BASELINE_MIGRATION]!) },
    { name: "202601010200_c.sql", sha256: sha(C) },
  ]);
  expect((await migrate(db.store, dirOf(newChain))).applied).toEqual([]);
});

test("a host that also ran a file after the squash keeps that file's row", async () => {
  const db = await built({ ...oldChain, "202601010200_c.sql": C });
  expect((await migrate(db.store, dirOf(newChain))).applied).toEqual([]);
  expect((await ledger(db)).map((r) => r.name)).toEqual([BASELINE_MIGRATION, "202601010200_c.sql"]);
});

test("a ledger that is not exactly the squashed files is refused with the release to update through, and left as it was", async () => {
  for (const files of [{ "202601010000_a.sql": A }, { ...oldChain, "202601010100_b.sql": `${B}\n` }]) {
    const db = await built(files);
    const was = await ledger(db);
    await expect(migrate(db.store, dirOf(newChain))).rejects.toThrow(/from before the baseline: update through core-2099\.1\.1 first/);
    expect(await ledger(db)).toEqual(was);
  }
});

test("a fresh install applies the baseline and the files after it", async () => {
  const db = await built(newChain);
  expect((await ledger(db)).map((r) => r.name)).toEqual([BASELINE_MIGRATION, "202601010200_c.sql"]);
});

// Module migrations run at module load, after core migrations: a core file that touches a `mod_*` table meets it in whatever
// shape the install's last module load left. The requeue reads the github module's 0014 table, and sets `retry_at` only once
// the module's 0018 has added it.
const REQUEUE = "202612170230_requeue_legacy_upgrade_problems.sql";
const packaged = readdirSync(migrationsDir).filter((f) => MIGRATION_FILE.test(f)).sort();
function packagedDir(files: string[]): URL {
  const to = mkdtempSync(join(tmpdir(), "packaged-"));
  for (const f of files) copyFileSync(new URL(f, migrationsDir), join(to, f));
  return pathToFileURL(`${to}/`);
}
const githubMigration = (file: string) => readFileSync(new URL(`../../modules/github/migrations/${file}`, import.meta.url), "utf8");

async function beforeRequeue() {
  const db = await emptyDb();
  drops.push(() => db.drop());
  await migrate(db.store, packagedDir(packaged.filter((f) => f < REQUEUE)));
  const ws = "00000000-0000-4000-8000-000000000001";
  const q = (sql: string, p: unknown[] = []) => db.store.pool.query(sql, p);
  await q("insert into core.workspaces (id) values ($1)", [ws]);
  await q("insert into core.module_schemas (workspace_id, module, schema) values ($1, 'github', 'mod_github')", [ws]);
  await q("create schema mod_github");
  await q(`set search_path = mod_github; ${githubMigration("0014_upgrade_problems.sql")}; reset search_path`);
  const fingerprint = "product-bug:upgrade-stuck";
  await q("insert into mod_github.upgrade_problems (position, fingerprint, args, sent) values ('1', $1, '{}', 'pass-stuck')", [fingerprint]);
  await q(
    `insert into events.log (workspace_id, position, source, source_id, kind, actor, body) values ($1, 2, 'github', 'o', 'call.outcome', '{"kind":"system"}', $2)`,
    [ws, { position: "pass-stuck", ref: fingerprint, connection: "github", tool: "github_product_issue", outcome: "refused", why: "the install's spend limit is reached" }],
  );
  return db;
}

test("core migrations succeed on a github module schema from before its retry_at column, and still requeue the stuck claim", async () => {
  const db = await beforeRequeue();
  expect((await migrate(db.store, packagedDir(packaged))).applied).toContain(REQUEUE);
  expect((await db.store.pool.query("select sent from mod_github.upgrade_problems")).rows).toEqual([{ sent: null }]);
  // The module's own 0018 then lands at load and the row is due at once.
  await db.store.pool.query(`set search_path = mod_github; ${githubMigration("0018_upgrade_problem_retry.sql")}; reset search_path`);
  expect((await db.store.pool.query("select sent, retry_at <= now() as due from mod_github.upgrade_problems")).rows).toEqual([{ sent: null, due: true }]);
});

test("a host that applied the requeue's shipped form takes its current form as applied, and its ledger converges", async () => {
  const db = await beforeRequeue();
  const shipped = readFileSync(new URL(`${REQUEUE}.accepted`, migrationsDir), "utf8").split(/\s+/).filter((s) => /^[0-9a-f]{64}$/.test(s))[1]!;
  await db.store.pool.query("insert into core_meta.migrations (name, sha256) values ($1, $2)", [REQUEUE, shipped]);
  const dir = packagedDir([...packaged, `${REQUEUE}.accepted`]);
  expect((await migrate(db.store, dir)).applied).not.toContain(REQUEUE);
  expect((await ledger(db)).find((r) => r.name === REQUEUE)?.sha256).toBe(sha(readFileSync(new URL(REQUEUE, migrationsDir), "utf8")));
  // Without its `.accepted` the shipped sha is an edit, refused as before.
  const other = await beforeRequeue();
  await other.store.pool.query("insert into core_meta.migrations (name, sha256) values ($1, $2)", [REQUEUE, shipped]);
  await expect(migrate(other.store, packagedDir(packaged))).rejects.toThrow(`${REQUEUE} was edited after it was applied`);
});
