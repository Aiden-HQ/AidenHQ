// Code review's waits past their bound (src/stuck.ts): each its own incident for the fleet's settler, raised once a tick, never
// again for the same episode, and resolved only on observed progress.
import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { until } from "../../../test/until.ts";
import { deliverPr, finishCheck, newRuns, postOutcome, tick, workPass, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const [A, B] = ["a", "b"].map((x) => x.repeat(40)) as [string, string];
const REPO = "acme/app";
const T = '"mod_code_review"';
const GATE = { engine: "codex", model: "m/gate", effort: "low", mandatory: true };
const WATCHED = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE] } } }] };
let pos = 14_000_000;
const pr = (number: number, head: string) => ({ number, head, base: "e".repeat(40), base_ref: "main", author: "dev", author_kind: "owner", draft: false, fork: false });
const event = (kind: string, data: Record<string, unknown>) => ({ position: String(pos++), kind, body: { resource: REPO, author: "dev", data } });

/** This module's incidents of PR 7, as the kernel keeps them: one task per cause. */
const incidents = async () => (await h.core.store.pool.query("select substr(m.marker, length('incident:code-review|') + 1) as cause, t.status from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker like 'incident:code-review|pr:acme/app/7:%' order by m.marker")).rows as { cause: string; status: string }[];
const open = async () => (await incidents()).filter((i) => i.status === "open").map((i) => i.cause);

test("a review waiting past its bound raises one incident, a replay raises nothing, and progress resolves it", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", pr(7, A))]);
  await newRuns(h);
  const run = await until("the review running", async () => (await h.db.owner.pool.query(`select id from ${T}.runs where status = 'running' and check_id is not null`)).rows[0]?.id as string | undefined, 20_000);
  // Running, but within its bound: nothing is raised.
  await tick(h);
  expect(await incidents()).toEqual([]);
  // Running far past anything the check takes: one incident, never critical, and the next tick raises no other.
  await h.db.owner.pool.query(`update ${T}.runs set started_at = now() - interval '5 hours', created_at = now() - interval '5 hours'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
  await tick(h);
  expect(await incidents()).toHaveLength(1);
  // The review ends but its post is not confirmed yet: still the same owed review, the same incident, nothing resolved.
  await finishCheck(h, run, { findings: [] });
  await workPass(h);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
  // Its post lands: the review is no longer owed, and the incident is resolved.
  await postOutcome(h, run);
  await until("the review posted", async () => { await workPass(h); return (await h.db.owner.pool.query(`select 1 from ${T}.runs where posted = 'posted'`)).rowCount || undefined; }, 20_000);
  await tick(h);
  expect(await open()).toEqual([]);
  expect(await incidents()).toEqual([{ cause: "pr:acme/app/7:review-open", status: "done" }]);
});

test("a stuck review's incident is resolved when the PR's head moves on", async () => {
  h = await fresh({ code_review: WATCHED }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", pr(7, A))]);
  await newRuns(h);
  await h.db.owner.pool.query(`update ${T}.runs set started_at = now() - interval '5 hours', created_at = now() - interval '5 hours'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
  await deliverPr(h, [event("pull_request.synchronize", pr(7, B))]);
  await workPass(h);
  await tick(h);
  expect(await open()).toEqual([]);
});

test("a review one reviewer posted does not hide the wait of another mandatory reviewer", async () => {
  const two = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE, { ...GATE, model: "m/second" }] } } }] };
  h = await fresh({ code_review: two }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", pr(7, A))]);
  await newRuns(h);
  await h.db.owner.pool.query(`update ${T}.runs set created_at = now() - interval '5 hours'`);
  // The first reviewer's review posted (later than the second's attempt); the second is still owed.
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done', posted = 'posted', created_at = now() - interval '4 hours' where model = 'm/gate'`);
  await h.db.owner.pool.query(`update ${T}.runs set status = 'running', started_at = now() - interval '5 hours' where model = 'm/second'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
});

test("the incident stays open while another mandatory review is still owed after the oldest one posts", async () => {
  const two = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE, { ...GATE, model: "m/second" }] } } }] };
  h = await fresh({ code_review: two }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", pr(7, A))]);
  await newRuns(h);
  await h.db.owner.pool.query(`update ${T}.runs set status = 'running', started_at = now() - interval '6 hours', created_at = now() - interval '5 hours'`);
  await h.db.owner.pool.query(`update ${T}.runs set created_at = now() - interval '6 hours' where model = 'm/gate'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
  // The older review posts; the other is still owed from a later start: the same stuck PR, the incident stays.
  await h.db.owner.pool.query(`update ${T}.runs set status = 'done', posted = 'posted' where model = 'm/gate'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
});
