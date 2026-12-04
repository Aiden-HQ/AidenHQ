import { expect, it } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { scopeIssues, sourceHealth, type WarehouseDeps } from "../src/sources.js";

// /internal/sources' two scope lists (sources.ts scopeIssues) against real Postgres SQL (PGlite): a scope whose newest pass is
// `status = 'retired'` is in neither, and a re-added scope whose newest pass is a normal failure returns to both.
const H = 3_600_000;

async function setup() {
  const pg = new PGlite();
  await pg.exec(`CREATE SCHEMA src_meta;
    CREATE TABLE src_meta.ingest_run (
      id bigserial PRIMARY KEY, source text NOT NULL, scope text NOT NULL, started_at timestamptz NOT NULL,
      finished_at timestamptz NOT NULL DEFAULT now(), rows integer NOT NULL DEFAULT 0, error text, commit text, status text,
      total integer, fetched integer, finished boolean);`);
  let t = Date.now();
  // One pass: `ago` hours before now. `error` null is a good pass; `retired` writes the non-error marker.
  // `finished` defaults to true: an old-style completed row. Pass null to write a row from before the column existed.
  const run = async (scope: string, ago: number, o: { error?: string; status?: string; total?: number; fetched?: number; finished?: boolean | null; source?: string } = {}) =>
    pg.query(
      `INSERT INTO src_meta.ingest_run (source, scope, started_at, finished_at, rows, error, status, total, fetched, finished) VALUES ($7, $1, $2, $2, 0, $3, $4, $5, $6, $8)`,
      [scope, new Date(t - ago * H), o.error ?? null, o.status ?? null, o.total ?? null, o.fetched ?? null, o.source ?? "github", o.finished === undefined ? true : o.finished],
    );
  const deps = { pool: { query: (text: string, values?: unknown[]) => pg.query(text, values as never[]) as never } } as unknown as Pick<WarehouseDeps, "pool">;
  return { pg, run, deps };
}

it("a retired scope is in neither list; the same scope failing again returns to both", async () => {
  const { run, deps } = await setup();
  // Kept: failing every pass for over a day.
  await run("org:kept", 30, { error: "boom" });
  await run("org:kept", 2, { error: "boom" });
  // Removed: its last passes failed, then its writer retired it. No newer pass ever comes.
  await run("org:removed", 50, { error: "org restricts OAuth apps" });
  await run("org:removed", 45, { error: "org restricts OAuth apps" });
  await run("org:removed", 40, { status: "retired" });
  // Short: the last two completed passes both fetched fewer records than the source held.
  await run("org:short", 30, { total: 10, fetched: 8 });
  await run("org:short", 2, { total: 10, fetched: 8 });
  // A short scope then retired: out too.
  await run("org:short-removed", 30, { total: 10, fetched: 8 });
  await run("org:short-removed", 2, { total: 10, fetched: 8 });
  await run("org:short-removed", 1, { status: "retired" });

  const first = await scopeIssues(deps);
  expect(first.failing.map((r) => r.scope)).toEqual(["org:kept"]);
  expect(first.short.map((r) => r.scope)).toEqual(["org:short"]);

  // Later it is configured again: its re-sync baselines (a good pass), then every pass fails, so its key returns by itself.
  await run("org:removed", 28, { total: 3, fetched: 3 });
  await run("org:removed", 26, { error: "org restricts OAuth apps" });
  await run("org:removed", 1, { error: "org restricts OAuth apps" });
  const again = await scopeIssues(deps);
  expect(again.failing.map((r) => r.scope).sort()).toEqual(["org:kept", "org:removed"]);
  expect(again.short.map((r) => r.scope)).toEqual(["org:short"]);
});

it("the short list compares only finished passes: an unfinished pass between two finished ones changes nothing", async () => {
  const { run, deps } = await setup();
  // Two finished short passes flag on their own.
  await run("org:plain", 30, { total: 10, fetched: 8 });
  await run("org:plain", 2, { total: 10, fetched: 8 });
  // The same pair with an unfinished pass (budget out) in between that read the whole total it saw: it is not compared, so the
  // two finished ones still flag (a query that took the last two rows reporting a total would see this one as full and go quiet).
  await run("org:between", 30, { total: 10, fetched: 8 });
  await run("org:between", 20, { total: 10, fetched: 10, finished: false });
  await run("org:between", 2, { total: 10, fetched: 8 });
  // Two finished passes that read the whole scope do not flag.
  await run("org:whole", 30, { total: 10, fetched: 10 });
  await run("org:whole", 2, { total: 10, fetched: 10 });
  // Rows from before the column existed (finished NULL) are never compared, even short of the total.
  await run("org:old", 30, { total: 10, fetched: 8, finished: null });
  await run("org:old", 2, { total: 10, fetched: 8, finished: null });

  const out = await scopeIssues(deps);
  expect(out.short.map((r) => r.scope).sort()).toEqual(["org:between", "org:plain"]);
});

it("a re-added scope starts fresh: failures and short passes from before its retirement never reopen its key", async () => {
  const { run, deps } = await setup();
  // Failed for days, retired, then re-added minutes ago and its first pass failed: not yet 24 hours of failures.
  await run("org:acme", 50, { error: "boom" });
  await run("org:acme", 45, { error: "boom" });
  await run("org:acme", 40, { status: "retired" });
  await run("org:acme", 0.1, { error: "boom" });
  // A scope short in its last two passes before the retirement, re-added and now passing normally: not short.
  await run("org:short", 50, { total: 10, fetched: 8 });
  await run("org:short", 45, { total: 10, fetched: 8 });
  await run("org:short", 40, { status: "retired" });
  await run("org:short", 0.1, { total: 10, fetched: 10 });

  const out = await scopeIssues(deps);
  expect(out.failing.map((r) => r.scope)).toEqual([]);
  expect(out.short.map((r) => r.scope)).toEqual([]);
});

it("a retirement marker never counts as a source's or a scope's last good pass, and a fully retired source drops out", async () => {
  const { run, deps } = await setup();
  await run("org:acme", 40, { error: "boom" });
  await run("org:acme", 1, { status: "retired" });
  // This scope's only non-error row is a marker: it is not a good pass. With nothing else synced, the source drops out.
  expect(await sourceHealth(deps)).toEqual([]);

  // A still-synced scope keeps the source reported, and the retirement marker is not its last good pass.
  await run("org:live", 3, { total: 5, fetched: 5 });
  await run("org:live", 0.1, { error: "boom" });
  expect(await sourceHealth(deps)).toEqual([{ source: "github", last_ok: expect.any(Date), failing: true }]);

  // Every scope retired: the source is not reported at all (its sync is off).
  await run("org:live", 0.05, { status: "retired" });
  expect(await sourceHealth(deps)).toEqual([]);

  // Re-added and already failing: the success from before its retirement is not its last good pass, so the alert is not held.
  await run("org:live", 0.01, { error: "boom" });
  expect(await sourceHealth(deps)).toEqual([{ source: "github", last_ok: null, failing: true }]);
});

it("a retired row is only the newest one that counts: an older retirement does not hide a later failure", async () => {
  const { run, deps } = await setup();
  await run("org:acme", 40, { status: "retired" });
  await run("org:acme", 30, { error: "boom" });
  await run("org:acme", 1, { error: "boom" });
  const out = await scopeIssues(deps);
  expect(out.failing.map((r) => r.scope)).toEqual(["org:acme"]);
});

it("a scope with one failure and no pass after it is not 'every pass has failed' (a rename leaves exactly that behind)", async () => {
  const { run, deps } = await setup();
  // The old scope of a renamed repo: one failed pass, then nothing syncs it, and no retired marker was written.
  await run("repo:local/old-instance", 30, { error: "outbox stalled: kernel not accepting" });
  // A live scope that has failed every pass for over a day: still reported.
  await run("repo:acme/live", 30, { error: "boom" });
  await run("repo:acme/live", 2, { error: "boom" });

  const out = await scopeIssues(deps);
  expect(out.failing.map((r) => r.scope)).toEqual(["repo:acme/live"]);
  // Once a second pass fails on the old scope it is a real run of failures: it comes back by itself.
  await run("repo:local/old-instance", 1, { error: "outbox stalled: kernel not accepting" });
  expect((await scopeIssues(deps)).failing.map((r) => r.scope).sort()).toEqual(["repo:acme/live", "repo:local/old-instance"]);
});
