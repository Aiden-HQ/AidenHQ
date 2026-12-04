import { expect, it } from "bun:test";
import { scopeIssues } from "../src/sources.js";
import { setup } from "./scope-issues-kit.js";

// /internal/sources' two scope lists (sources.ts scopeIssues) against real Postgres SQL (PGlite): a scope whose newest pass is
// `status = 'retired'` is in neither, and a re-added scope whose newest pass is a normal failure returns to both.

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
