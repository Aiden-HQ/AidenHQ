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

// Every shipped sidecar names its file's current sha first: a stale one would refuse the hosts it exists to let through.
test("each packaged .accepted names its migration's current sha", () => {
  const stale = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql.accepted"))
    .filter((f) => {
      const file = f.replace(/\.accepted$/, "");
      const lines = readFileSync(new URL(f, migrationsDir), "utf8").split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f]{64}$/.test(l));
      return lines[0] !== sha(readFileSync(new URL(file, migrationsDir), "utf8")) || lines.length < 2;
    });
  expect(stale).toEqual([]);
});

// A shipped file fixed in place declares the sha it shipped with in `<file>.accepted`: a host that applied that form takes the
// fixed file as applied and its ledger row moves to the fixed sha. Only entry lines count, never a digest inside a comment.
test("an applied file's shipped sha listed in its .accepted counts as applied, and the ledger takes the current sha", async () => {
  const shipped = "create table public.acc_a (id int primary key);";
  const fixed = "create table if not exists public.acc_a (id int primary key);";
  const db = await built({ "202601010000_a.sql": shipped });
  const files = { "202601010000_a.sql": fixed, "202601010100_c.sql": C };
  await expect(migrate(db.store, dirOf(files))).rejects.toThrow("202601010000_a.sql was edited after it was applied");
  const accepted = `# was ${sha("not this one")}\n${sha(fixed)}\n# the shipped form\n${sha(shipped)}\n`;
  expect((await migrate(db.store, dirOf({ ...files, "202601010000_a.sql.accepted": accepted }))).applied).toEqual(["202601010100_c.sql"]);
  expect(await ledger(db)).toEqual([
    { name: "202601010000_a.sql", sha256: sha(fixed) },
    { name: "202601010100_c.sql", sha256: sha(C) },
  ]);
});

// Module migrations run at module load, after core migrations: a core file that touches a `mod_*` table meets it in whatever
// shape the install's last module load left. The requeue reads the github module's 0014 table and sets `retry_at` only once
// the module's 0018 has added it.
test("the core migrator applies the legacy requeue on a github schema from before retry_at, and still requeues the stuck claim", async () => {
  const requeue = "202612170230_requeue_legacy_upgrade_problems.sql";
  const db = await emptyDb();
  drops.push(() => db.drop());
  await migrate(db.store, migrationsDir);
  const q = (sql: string, p: unknown[] = []) => db.store.pool.query(sql, p);
  const github = (file: string) => readFileSync(new URL(`../../modules/github/migrations/${file}`, import.meta.url), "utf8");
  const ws = "00000000-0000-4000-8000-000000000001";
  const fingerprint = "product-bug:upgrade-stuck";
  await q("insert into core.workspaces (id) values ($1)", [ws]);
  await q("insert into core.module_schemas (workspace_id, module, schema) values ($1, 'github', 'mod_github')", [ws]);
  await q(`create schema mod_github; set search_path = mod_github; ${github("0014_upgrade_problems.sql")}; reset search_path`);
  await q("insert into mod_github.upgrade_problems (position, fingerprint, args, sent) values ('1', $1, '{}', 'pass-stuck')", [fingerprint]);
  await q(`insert into events.log (workspace_id, position, source, source_id, kind, actor, body) values ($1, 2, 'github', 'o', 'call.outcome', '{"kind":"system"}', $2)`, [
    ws,
    { position: "pass-stuck", ref: fingerprint, connection: "github", tool: "github_product_issue", outcome: "refused", why: "the install's spend limit is reached" },
  ]);
  // The install as it was before the requeue: every other core migration applied, the requeue still owed.
  await q("delete from core_meta.migrations where name = $1", [requeue]);
  const dir = mkdtempSync(join(tmpdir(), "requeue-"));
  for (const f of readdirSync(migrationsDir).filter((n) => MIGRATION_FILE.test(n))) copyFileSync(new URL(f, migrationsDir), join(dir, f));
  writeFileSync(join(dir, requeue), readFileSync(new URL("../../migrations/202612170230_requeue_legacy_upgrade_problems.sql", import.meta.url), "utf8"));
  expect((await migrate(db.store, pathToFileURL(`${dir}/`))).applied).toEqual([requeue]);
  expect((await q("select sent from mod_github.upgrade_problems")).rows).toEqual([{ sent: null }]);
  // The module's own 0018 then lands at load and the row is due at once.
  await q(`set search_path = mod_github; ${github("0018_upgrade_problem_retry.sql")}; reset search_path`);
  expect((await q("select sent, retry_at <= now() as due from mod_github.upgrade_problems")).rows).toEqual([{ sent: null, due: true }]);
});
