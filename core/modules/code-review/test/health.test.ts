import { expect, test } from "bun:test";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { OUTAGE_RUNS, stateOf } from "../src/health.ts";
import { until } from "../../../test/until.ts";
import { deliverPr, finishCheck, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

// A run of review checks that fail to run reaches the fleet's settler through `module.health` (fleet_status `degraded_modules`).

// One world for the file, emptied before each journey.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const REPO = "acme/app";
const FILES = [{ filename: "src/a.ts", additions: 20, deletions: 5 }];
// Far above the event log's own positions: a handler keeps its deliveries by position, live ones included.
let pos = 11_000_000;
const opened = (number: number) => ({
  position: String(pos++), kind: "pull_request.opened",
  body: { resource: REPO, author: "dev", data: { number, head: String(number).padStart(40, "0"), base: "e".repeat(40), base_ref: "main", author_kind: "owner", draft: false, fork: false } },
});
/** Opens PR `number` and returns its opening review once started (a failed PR's retry may start beside it, so it is picked by PR). */
async function open(x: HostWorld, number: number): Promise<string> {
  await deliverPr(x, [opened(number)]);
  return until(`PR ${number}'s review to start`, async () => (await x.db.owner.pool.query(`select id from "mod_code_review".runs where repo = $1 and number = $2 and kind = 'auto' and check_id is not null`, [REPO, number])).rows[0]?.id as string | undefined, 20_000);
}
const health = async (x: HostWorld) => (await x.core.store.pool.query("select detail from core.module_health where module = 'code-review'")).rows;

const at = (min: number) => new Date(Date.UTC(2026, 11, 9, 4, min));
const ended = (status: string, pr: string, min: number, bare = true, why: string | null = null) => ({ status, bare, why, pr, at: at(min) });

test("three failed-to-run reviews across two PRs are degraded with the newest reason; fewer, one PR, or a review that ran are not", () => {
  const bad = [ended("failed", "a/b#3", 30, true, "the review check failed: fatal: path '.gitattributes' does not exist"), ended("failed", "a/b#2", 20), ended("failed", "a/b#1", 10)];
  expect(stateOf(bad)).toEqual({ state: "degraded", detail: expect.stringContaining(`the last ${OUTAGE_RUNS} review checks failed to run across 3 PRs (since 2026-12-09T04:10:00.000Z); the latest: the review check failed: fatal: path '.gitattributes'`) });
  // Short of an outage but no review that ran: no evidence either way, so nothing is said.
  expect(stateOf(bad.slice(0, 2)).state).toBe("unknown");
  expect(stateOf([])).toEqual({ state: "unknown" });
  // A review that ran is the evidence ok names.
  expect(stateOf([ended("done", "a/b#4", 40), ...bad])).toEqual({ state: "ok", evidence: "the review of a/b#4 ran (ended 2026-12-09T04:40:00.000Z)" });
  // A review that withheld findings ran (it has a receipt); a PR failing alone is that PR's trouble, not an outage.
  expect(stateOf([ended("failed", "a/b#3", 30, false), ended("failed", "a/b#2", 20), ended("failed", "a/b#1", 10)]).state).toBe("ok");
  expect(stateOf([ended("failed", "a/b#1", 30), ended("failed", "a/b#1", 20), ended("failed", "a/b#1", 10)]).state).toBe("unknown");
  expect(stateOf([ended("failed", "a/b#9", 30, true, "x".repeat(900)), ended("failed", "a/b#2", 20), ended("failed", "a/b#1", 10)])).toMatchObject({ detail: expect.stringMatching(/^.{300}$/) });
});

test("consecutive failed checks on different PRs raise one degraded signal with the real reason, and the next review that runs clears it", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] } }, FILES);
  const runs = [await open(h, 1), await open(h, 2)];
  for (const r of runs) await finishCheck(h, r, { findings: [] }, { verdict: "fail" });
  expect(await health(h)).toEqual([]);
  runs.push(await open(h, 3));
  await finishCheck(h, runs[2]!, { findings: [] }, { verdict: "fail" });
  const rows = await health(h);
  expect(rows).toHaveLength(1);
  expect(String(rows[0]?.detail)).toContain("the last 3 review checks failed to run across 3 PRs");
  expect(String(rows[0]?.detail)).toContain("the review check failed: no finder finished");
  // A review that ran clears it.
  const fine = await open(h, 4);
  await finishCheck(h, fine, { findings: [] });
  expect(await health(h)).toEqual([]);
}, 30_000);
