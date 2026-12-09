import { expect, it } from "bun:test";
import { scopeIssues, sourceHealth } from "../src/sources.js";
import { H, setup } from "./scope-issues-kit.js";

// /internal/sources' two scope lists (sources.ts scopeIssues) and its per-source health (sourceHealth) against real Postgres SQL
// (PGlite): a scope whose newest pass is `status = 'retired'` or only has `status = 'gap'` markers is in neither, a gap is not a
// good pass, and a re-added scope whose newest pass is a normal failure returns to both.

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

it("a short scope's row carries its latest pass and cut reason and its last finished pass", async () => {
  const { run, deps } = await setup();
  // Two finished short passes, then a cut pass that names its reason: the scope is still short, and the row says what its
  // current state is rather than only the counts from the finished passes.
  await run("org:cut", 30, { total: 558, fetched: 520, finished: true });
  await run("org:cut", 20, { total: 558, fetched: 540, finished: true });
  await run("org:cut", 3, { total: 558, fetched: 558, finished: false, detail: "the rate reserve ended this pass" });
  // Its twin with a gap marker after the cut pass: a gap is not a pass, so the cut pass is still the latest one.
  await run("org:gapped", 30, { total: 10, fetched: 8 });
  await run("org:gapped", 20, { total: 10, fetched: 8 });
  await run("org:gapped", 3, { total: 10, fetched: 8, finished: false, detail: "a releases/deployments batch was refused" });
  await run("org:gapped", 1, { status: "gap", detail: "feed gap" });

  const out = await scopeIssues(deps);
  const cut = out.short.find((r) => r.scope === "org:cut")!;
  expect(cut).toMatchObject({ source: "github", scope: "org:cut", total: 558, fetched: 540 });
  expect(cut.latest_finished).toBe(false);
  expect(cut.detail).toBe("the rate reserve ended this pass");
  // The latest pass is the cut one, 3 hours ago; the last finished one is the short pass 20 hours ago.
  const hours = (d: unknown) => Math.round((Date.now() - new Date(d as Date).getTime()) / H);
  expect(hours(cut.latest_at)).toBe(3);
  expect(hours(cut.last_finished_at)).toBe(20);
  const gapped = out.short.find((r) => r.scope === "org:gapped")!;
  expect(gapped).toMatchObject({ latest_finished: false, detail: "a releases/deployments batch was refused" });
  expect(hours(gapped.latest_at)).toBe(3);
  // A failed latest pass carries its error, not a cut detail: the Steward reports the failure it was.
  await run("org:failed", 30, { total: 10, fetched: 8 });
  await run("org:failed", 20, { total: 10, fetched: 8 });
  await run("org:failed", 3, { error: "credentials were rejected", finished: false });
  const failed = (await scopeIssues(deps)).short.find((r) => r.scope === "org:failed")!;
  expect(failed).toMatchObject({ latest_finished: false, latest_error: "credentials were rejected" });
  expect(hours(failed.latest_at)).toBe(3);
  // A finished pass that reported no total is not counted in the two, but it still finished: the last finished time is its own.
  await run("org:late", 30, { total: 10, fetched: 8 });
  await run("org:late", 20, { total: 10, fetched: 8 });
  await run("org:late", 3, { finished: true });
  const late = (await scopeIssues(deps)).short.find((r) => r.scope === "org:late")!;
  expect(late).toMatchObject({ total: 10, fetched: 8, latest_finished: true, detail: null });
  expect(hours(late.last_finished_at)).toBe(3);
});

it("a scope whose passes keep being cut stays listed after its counted shortfall ages out, and a fresh shortfall lists it at once", async () => {
  const { run, deps } = await setup();
  // Two finished short passes ten days ago opened the key; since then every pass is cut before finishing. Their age keeps
  // them out of the listing window's two-pass test, but the cut rows keep the scope listed and still quote the counts: the
  // shortfall was real and is the only evidence of the records being missed.
  await run("org:cut", 240, { total: 558, fetched: 520, finished: true });
  await run("org:cut", 230, { total: 558, fetched: 540, finished: true });
  await run("org:cut", 3, { total: 558, fetched: 558, finished: false, detail: "the rate reserve ended this pass" });
  // A scope whose only counted finished pass was complete and is 10 days old: cut rows since still list it, and `short`
  // stays false so the key does not call a complete pass a shortfall.
  await run("org:whole", 240, { total: 558, fetched: 558, finished: true });
  await run("org:whole", 3, { total: 558, fetched: 558, finished: false, detail: "the rate reserve ended this pass" });
  // A scope cut within eight days with no finished pass at all: fresh cut rows alone list it, with no counts to quote.
  await run("org:never", 2, { total: 558, fetched: 558, finished: false, detail: "a releases/deployments batch was refused" });

  const out = await scopeIssues(deps);
  const cut = out.short.find((r) => r.scope === "org:cut")!;
  expect(cut).toMatchObject({ total: 558, fetched: 540, short: true, latest_finished: false, detail: "the rate reserve ended this pass" });
  // The counted passes are 10 days back; the latest pass is the cut one three hours ago.
  const hours = (d: unknown) => Math.round((Date.now() - new Date(d as Date).getTime()) / H);
  expect(hours(cut.latest_at)).toBe(3);
  expect(hours(cut.last_finished_at)).toBe(230);
  const whole = out.short.find((r) => r.scope === "org:whole")!;
  // The newest counted pass it has is complete: counts are returned but flagged not short, so the Steward quotes no shortfall.
  expect(whole).toMatchObject({ total: 558, fetched: 558, short: false, latest_finished: false, detail: "the rate reserve ended this pass" });
  expect(hours(whole.latest_at)).toBe(3);
  const never = out.short.find((r) => r.scope === "org:never")!;
  expect(never).toMatchObject({ total: null, fetched: null, short: false, latest_finished: false, detail: "a releases/deployments batch was refused", last_finished_at: null });
  expect(hours(never.latest_at)).toBe(2);
});

it("the 8-day cut clause covers only scopes whose writer has ever reported completion", async () => {
  const { run, deps } = await setup();
  // A writer that never records completion: every pass is unfinished and reports no total. Its data still flows, so the
  // latest pass is not a cut and the scope is not listed (the old code listed every such scope as cut).
  await run("org:silent", 30, { finished: false });
  await run("org:silent", 2, { finished: false });
  // A writer that reported a total once, then stopped finishing: it is cut, and the clause still lists it.
  await run("org:reported", 240, { total: 10, fetched: 9 });
  await run("org:reported", 3, { finished: false });

  const out = await scopeIssues(deps);
  expect(out.short.map((r) => r.scope)).toEqual(["org:reported"]);
  expect(out.short[0]).toMatchObject({ reports_completion: true, latest_finished: false });

  // A writer that reported `finished = true` once (no total) is completion-reporting too: recent cut rows still list it.
  await run("org:finished", 240, { finished: true });
  await run("org:finished", 3, { finished: false });
  const finished = (await scopeIssues(deps)).short.find((r) => r.scope === "org:finished")!;
  expect(finished).toMatchObject({ reports_completion: true, latest_finished: false });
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

it("a gap marker is not a source: a name whose only rows are gaps is not in sourceHealth at all", async () => {
  const { run, deps } = await setup();
  // The phantom `gmail_feed` shape: Drive page-token gaps under a name that has no pass and no schema.
  await run("account:acme", 30, { source: "gmail_feed", status: "gap", detail: "Drive rejected the changes page token" });
  await run("account:acme", 25, { source: "gmail_feed", status: "gap", detail: "Drive rejected the changes page token" });
  expect(await sourceHealth(deps)).toEqual([]);

  // A real scope of the same name keeps the source reported; the gap-only scope adds nothing to it.
  await run("org:live", 3, { source: "gmail_feed", total: 5, fetched: 5 });
  expect(await sourceHealth(deps)).toEqual([{ source: "gmail_feed", last_ok: expect.any(Date), failing: false }]);
});

it("a real failure, then a gap: the gap neither clears it nor refreshes the last good pass", async () => {
  const { run, deps } = await setup();
  // Failed every pass for over a day, then a gap, then nothing: still failing in both reads.
  await run("org:dead", 30, { error: "boom" });
  await run("org:dead", 2, { error: "boom" });
  await run("org:dead", 1, { status: "gap", detail: "feed gap" });
  expect(await sourceHealth(deps)).toEqual([{ source: "github", last_ok: null, failing: true }]);
  expect((await scopeIssues(deps)).failing.map((r) => r.scope)).toEqual(["org:dead"]);

  // A good pass, then a gap: `last_ok` is the good pass's time, not the gap's.
  await run("org:ok", 10, { total: 5, fetched: 5 });
  await run("org:ok", 1, { status: "gap", detail: "feed gap" });
  const [gmailRow] = await sourceHealth(deps);
  const lastOk = new Date(gmailRow!.last_ok as Date).getTime();
  expect(lastOk).toBeGreaterThan(Date.now() - 11 * H);
  expect(lastOk).toBeLessThan(Date.now() - 9 * H);
});

it("a running start row is not a pass: a scope failing every pass then starting one still reads failing with its older last_ok", async () => {
  const { run, deps } = await setup();
  // Failed every pass for over a day, then a new pass started (its start row) and is still running: neither list may treat that
  // start as a good pass, and both reads must keep the failure and the last good pass from before it.
  await run("org:dead", 40, { total: 5, fetched: 5 });
  await run("org:dead", 30, { error: "boom" });
  await run("org:dead", 20, { error: "boom" });
  await run("org:dead", 1, { status: "running" });
  const [row] = await sourceHealth(deps);
  expect(row).toEqual({ source: "github", last_ok: expect.any(Date), failing: true });
  // `last_ok` is the good pass 40 hours ago, not the start row an hour ago.
  expect(new Date(row!.last_ok as Date).getTime()).toBeLessThan(Date.now() - 39 * H);
  expect((await scopeIssues(deps)).failing.map((r) => r.scope)).toEqual(["org:dead"]);

  // A source whose newest row is a running start, after two failed passes: still failing, and no good pass at all.
  await run("org:new", 30, { source: "docs", error: "boom" });
  await run("org:new", 20, { source: "docs", error: "boom" });
  await run("org:new", 1, { source: "docs", status: "running" });
  expect(await sourceHealth(deps)).toContainEqual({ source: "docs", last_ok: null, failing: true });
  expect((await scopeIssues(deps)).failing.map((r) => r.scope).sort()).toEqual(["org:dead", "org:new"]);

  // A running start with no finished pass before it is not a pass: the scope is in neither list and the source drops out.
  await run("org:only-running", 1, { source: "run_only", status: "running" });
  expect(await sourceHealth(deps)).not.toContainEqual(expect.objectContaining({ source: "run_only" }));

  // Two short finished passes, then a running start: still the same last two finished passes, so still short.
  await run("org:short", 30, { total: 10, fetched: 8 });
  await run("org:short", 20, { total: 10, fetched: 8 });
  await run("org:short", 1, { status: "running" });
  expect((await scopeIssues(deps)).short.map((r) => r.scope)).toEqual(["org:short"]);
});

it("a gap is never the scope's last good pass: failures after a good pass still count through a later gap", async () => {
  const { run, deps } = await setup();
  // Good pass, two failures, then a gap: the gap is not the last good pass, so the streak still counts from the good one.
  await run("org:after", 40, { total: 5, fetched: 5 });
  await run("org:after", 30, { error: "boom" });
  await run("org:after", 20, { error: "boom" });
  await run("org:after", 1, { status: "gap", detail: "feed gap" });
  // A scope with only gap rows has no pass at all: in neither list.
  await run("org:marker", 30, { status: "gap", detail: "feed gap" });
  await run("org:marker", 2, { status: "gap", detail: "feed gap" });
  // Two short finished passes with a later gap: the gap is not a pass, so they are still its last two finished passes.
  await run("org:short", 30, { total: 10, fetched: 8 });
  await run("org:short", 20, { total: 10, fetched: 8 });
  await run("org:short", 1, { status: "gap", detail: "feed gap" });

  const out = await scopeIssues(deps);
  expect(out.failing.map((r) => r.scope)).toEqual(["org:after"]);
  // `since` is the good pass at 40 hours ago, not the gap at one hour: the gap neither resets the streak nor becomes one.
  expect(new Date(out.failing[0]!.since as Date).getTime()).toBeLessThan(Date.now() - 39 * H);
  expect(out.short.map((r) => r.scope)).toEqual(["org:short"]);

  // The gap then a good pass is the recovery: the scope reports normally again.
  await run("org:after", 0.5, { total: 5, fetched: 5 });
  const recovered = await scopeIssues(deps);
  expect(recovered.failing.map((r) => r.scope)).toEqual([]);
  expect(await sourceHealth(deps)).toEqual([{ source: "github", last_ok: expect.any(Date), failing: false }]);
});

it("a security pass failure stays failing through a newer Zero Wire success, and a target row is not the pass", async () => {
  const { run, deps } = await setup();
  // Grype's database update failed but the feed came back: the Zero Wire row is newer and has no error. A watcher keyed on
  // the newest security scope would read the scanner healthy; the CVE `pass` row is what decides.
  await run("pass", 2, { source: "security", error: "failed: no target scanned (1 targets: grype db update)" });
  await run("zerowire", 1, { source: "security", total: 5, fetched: 5 });
  const [security] = (await sourceHealth(deps)).filter((r) => r.source === "security");
  expect(security).toEqual({ source: "security", last_ok: null, failing: true });

  // A target's own row ("absent from this pass's SBOM inventory") is a finding, not a failed pass: a clean `pass` recovers it.
  await run("pass", 0.5, { source: "security", total: 3, fetched: 3 });
  await run("image:acme/board:local", 0.4, { source: "security", error: "absent from this pass's SBOM inventory: findings unverified" });
  expect((await sourceHealth(deps)).filter((r) => r.source === "security")).toEqual([{ source: "security", last_ok: expect.any(Date), failing: false }]);
});

it("a warehouse without the pass-counter columns yet has no short scopes instead of failing", async () => {
  const pool = {
    query: async (text: string) => {
      if (text.includes("counted AS")) throw Object.assign(new Error("column i.finished does not exist"), { code: "42703" });
      return { rows: [] };
    },
  };
  // as: the fake pool stands in for pg.Pool at the read boundary; only query is used here.
  const out = await scopeIssues({ pool } as unknown as Parameters<typeof scopeIssues>[0]);
  expect(out).toEqual({ failing: [], short: [] });
});

it("a warehouse without the cut-detail column keeps its short scopes, without the detail", async () => {
  const asked: string[] = [];
  const pool = {
    query: async (text: string) => {
      asked.push(text);
      if (text.includes("i.detail")) throw Object.assign(new Error("column i.detail does not exist"), { code: "42703" });
      return { rows: [{ source: "github", scope: "org:short", total: 10, fetched: 8 }] };
    },
  };
  // as: the fake pool stands in for pg.Pool at the read boundary; only query is used here.
  const out = await scopeIssues({ pool } as unknown as Parameters<typeof scopeIssues>[0]);
  expect(out.short).toEqual([{ source: "github", scope: "org:short", total: 10, fetched: 8 }]);
  expect(asked.filter((t) => t.includes("counted AS"))).toHaveLength(2);
});
