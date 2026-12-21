import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BASELINE_MIGRATION } from "../../src/kinds/index.ts";
import { migrate } from "../../src/store/index.ts";
import { emptyDb } from "../harness.ts";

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

test("an accepted migration edit normalizes its ledger hash so the next squash still takes the install", async () => {
  const db = await built(oldChain);
  const edited = `${B}\n`;
  const sidecar = "202601010100_b.sql.accepted";
  expect((await migrate(db.store, dirOf({ ...oldChain, "202601010100_b.sql": edited, [sidecar]: `${sha(edited)}\n${sha(B)}\n` }))).applied).toEqual([]);
  expect(await ledger(db)).toContainEqual({ name: "202601010100_b.sql", sha256: sha(edited) });
  const reshaped = { ...oldChain, "202601010100_b.sql": edited };
  const nextSquash = { [BASELINE_MIGRATION]: squashed(ledgerOf(reshaped)), "202601010200_c.sql": C };
  expect((await migrate(db.store, dirOf(nextSquash))).applied).toEqual(["202601010200_c.sql"]);
  expect((await ledger(db)).map((r) => r.name)).toEqual([BASELINE_MIGRATION, "202601010200_c.sql"]);
});
