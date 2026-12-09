import { expect, test } from "bun:test";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { newRuns, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

// A crash between the kernel starting a run's check and the run recording it must not start a second paid check on reclaim.

// One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const REPO = "acme/app";
const T = '"mod_code_review"';
const event = (pos: number) => ({
  position: String(pos), kind: "pull_request.opened",
  body: { resource: REPO, author: "dev", data: { number: 7, head: "a".repeat(40), base: "e".repeat(40), base_ref: "main", author_kind: "owner", draft: false, fork: false } },
});
const deliver = async (x: HostWorld, pos: number) => {
  const r = await x.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events: [event(pos)] }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
};
const checks = async (x: HostWorld) => (await x.core.store.pool.query("select id from core.sandboxes where kind = 'check' order by id")).rows.map((r) => String(r.id));

test("a reclaim after a crash between checks.run and the record update finds the first check", async () => {
  h = await fresh({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1 } } }] } }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliver(h, 100);
  await newRuns(h);
  const first = await checks(h);
  expect(first).toHaveLength(1);
  // The crash: the check exists, but the run never recorded it and its claim has gone stale.
  await h.db.owner.pool.query(`update ${T}.runs set check_id = null, check_hash = null, status = 'running', started_at = now() - interval '20 minutes'`);
  await deliver(h, 101);
  await newRuns(h);
  expect(await checks(h)).toEqual(first);
  const run = (await h.db.owner.pool.query(`select check_id from ${T}.runs`)).rows;
  expect(run.map((r) => r.check_id)).toEqual(first);
});
