import { expect, test } from "bun:test";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { finishCheck, newRuns, postOutcome, bootReviewWorld, resetReviewWorld, type ReviewWorld } from "./world.ts";

// A new head supersedes the reviews of older heads (legacy), and one head gets one review.

// One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
const REPO = "acme/app";
const T = '"mod_code_review"';
const FILES = [{ filename: "src/a.ts", additions: 20, deletions: 5 }];
const watched = (standard: Record<string, unknown>) => ({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard } }] } });

let pos = 100;
const event = (kind: string, head: string, over: Record<string, unknown> = {}) => ({
  position: String(pos++), kind, body: { resource: REPO, author: "dev", data: { number: 7, head, base: "e".repeat(40), base_ref: "main", author_kind: "owner", draft: false, fork: false, ...over } },
});
async function deliver(x: HostWorld, ...events: ReturnType<typeof event>[]): Promise<string[]> {
  const r = await x.host.workers.invoke("code-review", "subscriber:code-review.on_pull_request", { events }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return (await newRuns(x)).map((e) => e.markers[0]!.replace("review:", ""));
}
const runs = async (x: HostWorld) => (await x.db.owner.pool.query(`select head, moment, status, why from ${T}.runs order by created_at, id`)).rows;
const gate = async (x: HostWorld, head: string) => {
  const r = await x.host.workers.invoke("code-review", "review:gate", { repo: REPO, number: 7, head }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as { verdict: string; reasons: { code: string }[] };
};

test("a push supersedes the review of the head it replaced: it posts nothing, and the newest head gets the push round", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  const [open] = await deliver(h, event("pull_request.opened", A));
  await finishCheck(h, open!, { findings: [] });
  await postOutcome(h, open!);
  const [atB] = await deliver(h, event("pull_request.synchronize", B));
  // C comes in its own delivery while B's push review runs: B's is superseded and C gets the one push round.
  const [atC] = await deliver(h, event("pull_request.synchronize", C));
  expect(atC).toBeDefined();
  expect(await runs(h)).toEqual([
    { head: A, moment: "open", status: "done", why: null },
    { head: B, moment: "push", status: "skipped", why: "superseded: a newer head is being reviewed" },
    { head: C, moment: "push", status: "running", why: null },
  ]);
  // Its box is stopped, to save the spend; the head's own review keeps running.
  const stops = async () => (await h!.db.owner.pool.query("select r.head, s.stop_reason from core.sandboxes s join \"mod_code_review\".runs r on r.check_id = s.id order by r.created_at, r.id")).rows;
  expect(await stops()).toEqual([{ head: A, stop_reason: null }, { head: B, stop_reason: "superseded" }, { head: C, stop_reason: null }]);
  // B's check still ends: its result is never recorded or posted.
  const late = (await finishCheck(h, atB!, { findings: [{ id: "f1", severity: "important", path: "src/a.ts", line: 3, title: "bug", why: "w", evidence: "e" }] })) as { tool?: string }[];
  expect(late.filter((e) => e.tool === "github_pr_review")).toEqual([]);
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.findings`)).rows).toEqual([{ n: 0 }]);
  expect((await gate(h, C)).reasons.map((r) => r.code)).toEqual(["running"]);
  await finishCheck(h, atC!, { findings: [] });
  await postOutcome(h, atC!);
  expect((await gate(h, C)).verdict).toBe("pass");
});

test("an opening review the new head's tier still opens with runs on; one it doesn't is superseded and the new head gets its own", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  // The push round is left: the opening review stands for the PR and B gets the push review.
  await deliver(h, event("pull_request.synchronize", B));
  expect(await runs(h)).toEqual([{ head: A, moment: "open", status: "running", why: null }, { head: B, moment: "push", status: "running", why: null }]);
  // The opening review that stands keeps its box.
  expect((await h.core.store.pool.query("select stop_reason from core.sandboxes where kind = 'check'")).rows).toEqual([{ stop_reason: null }, { stop_reason: null }]);
  // With no push review to follow it (push_rounds 0), the opening review is superseded and B is reviewed whole.
  h = await fresh(watched({ push_rounds: 0 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  await deliver(h, event("pull_request.synchronize", B));
  expect(await runs(h)).toEqual([{ head: A, moment: "open", status: "skipped", why: "superseded: a newer head is being reviewed" }, { head: B, moment: "open", status: "running", why: null }]);
  expect((await gate(h, B)).reasons.map((r) => r.code)).toEqual(["running"]);
  // A force-push back to A reviews A again: its superseded run is queued afresh, and its old check no longer names it.
  await deliver(h, event("pull_request.synchronize", A));
  expect(await runs(h)).toEqual([{ head: B, moment: "open", status: "skipped", why: "superseded: a newer head is being reviewed" }, { head: A, moment: "open", status: "running", why: null }]);
});

test("a draft marked ready with a new push gets one review on that head, whichever event comes first", async () => {
  for (const order of [["pull_request.synchronize", "pull_request.ready_for_review"], ["pull_request.ready_for_review", "pull_request.synchronize"]]) {
    h = await fresh(watched({ push_rounds: 1 }), FILES);
    expect(await deliver(h, event("pull_request.opened", A, { draft: true }))).toEqual([]);
    expect(await deliver(h, ...order.map((k) => event(k, B)))).toHaveLength(1);
    expect(await runs(h)).toEqual([{ head: B, moment: "open", status: "running", why: null }]);
  }
});

test("a PR closed or merged while its review runs stops it and drops its result; a queued review of a closed PR never starts", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  const [open] = await deliver(h, event("pull_request.opened", A));
  await deliver(h, event("pull_request.closed", A, { merged: true }));
  expect(await runs(h)).toEqual([{ head: A, moment: "open", status: "skipped", why: "the PR was merged" }]);
  expect((await h.db.owner.pool.query("select stop_reason from core.sandboxes where kind = 'check'")).rows).toEqual([{ stop_reason: "superseded" }]);
  // Its check still ends: the result is neither recorded nor posted.
  const late = (await finishCheck(h, open!, { findings: [{ id: "f1", severity: "important", path: "src/a.ts", line: 3, title: "bug", why: "w", evidence: "e" }] })) as { tool?: string }[];
  expect(late.filter((e) => e.tool === "github_pr_review")).toEqual([]);
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.findings`)).rows).toEqual([{ n: 0 }]);
  // A review queued before the close and not yet started is skipped when the starter next runs, and starts no box.
  await h.db.owner.pool.query(`insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status) values ('queued-1', $1, 7, $2, 'push', 'auto', 'codex', 'm', 'low', true, 'queued')`, [REPO, B]);
  const boxes = (await h.db.owner.pool.query("select count(*)::int as n from core.sandboxes where kind = 'check'")).rows[0].n;
  await deliver(h, event("pull_request.edited", A, { number: 8 }));
  expect((await h.db.owner.pool.query(`select status, why from ${T}.runs where id = 'queued-1'`)).rows).toEqual([{ status: "skipped", why: "the PR was closed" }]);
  expect((await h.db.owner.pool.query("select count(*)::int as n from core.sandboxes where kind = 'check'")).rows[0].n).toBe(boxes);
});

test("a PR reopened at the head its close cut short gets that review again", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  await deliver(h, event("pull_request.closed", A));
  expect((await runs(h)).map((r) => r.status)).toEqual(["skipped"]);
  await deliver(h, event("pull_request.reopened", A));
  expect(await runs(h)).toEqual([{ head: A, moment: "open", status: "running", why: null }]);
});
