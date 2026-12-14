// The module's work pass and its tick: reviews superseded by a newer head, a crash between a check and its record, and waits past
// their bound (src/stuck.ts). The pass's call budget (slow reads) has its own files: each runs real delays.
import { expect, test } from "bun:test";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { bootReviewWorld, callOutcome, deliverPr, drain, finishCheck, newRuns, postOutcome, resetReviewWorld, setFilesFail, settle, tick, workPass, type ReviewWorld } from "./world.ts";
import { tool } from "./review-helpers.ts";

// One world for the file, emptied before each journey; journeys use their own PRs and filter what they read.
const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);
let h: ReviewWorld;

const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
const E = "e".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';
const FILES = [{ filename: "src/a.ts", additions: 20, deletions: 5 }];
const GATE = { engine: "codex", model: "m/gate", effort: "low", mandatory: true };
const watched = (standard: Record<string, unknown>) => ({ code_review: { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard } }] } });
const STUCK = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE] } } }] };

// Far above the event log's own positions: a handler keeps its deliveries by position, live ones included.
let pos = 14_000_000;
const pr = (number: number, head: string, over: Record<string, unknown> = {}) => ({ number, head, base: E, base_ref: "main", author: "dev", author_kind: "owner", draft: false, fork: false, ...over });
const event = (kind: string, head: string, over: Record<string, unknown> = {}) => ({ position: String(pos++), kind, body: { resource: REPO, author: "dev", data: pr(7, head, over) } });
async function deliver(x: HostWorld, ...events: ReturnType<typeof event>[]): Promise<string[]> {
  await deliverPr(x, events);
  return (await newRuns(x)).map((e) => e.markers[0]!.replace("review:", ""));
}
const runs = async (x: HostWorld) => (await x.db.owner.pool.query(`select head, moment, status, why from ${T}.runs order by created_at, id`)).rows;
const gate = async (x: HostWorld, head: string) => {
  const r = await x.host.workers.invoke("code-review", "review:gate", { repo: REPO, number: 7, head }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as { verdict: string; reasons: { code: string }[] };
};

// --- A new head supersedes the reviews of older heads, and one head gets one review.
test("a push supersedes the review of the head it replaced: it posts nothing, and the newest head gets the push round", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  const [open] = await deliver(h, event("pull_request.opened", A));
  await finishCheck(h, open!, { findings: [] });
  await postOutcome(h, open!);
  await deliver(h, event("pull_request.synchronize", B));
  // B's push review is started and linked to its box before C arrives.
  const linked = async (head: string) => String((await h.db.owner.pool.query(`select id from ${T}.runs where head = $1 and check_id is not null`, [head])).rows[0]?.id);
  const atB = await linked(B);
  // C comes in its own delivery while B's push review runs: B's is superseded and C gets the one push round.
  await deliver(h, event("pull_request.synchronize", C));
  const atC = await linked(C);
  expect(await runs(h)).toEqual([
    { head: A, moment: "open", status: "done", why: null },
    { head: B, moment: "push", status: "skipped", why: "superseded: a newer head is being reviewed" },
    { head: C, moment: "push", status: "running", why: null },
  ]);
  // Its box is stopped, to save the spend; the head's own review keeps running.
  const stops = async () => (await h!.db.owner.pool.query("select r.head, s.stop_reason from core.sandboxes s join \"mod_code_review\".runs r on r.check_id = s.id order by r.created_at, r.id")).rows;
  expect(await stops()).toEqual([{ head: A, stop_reason: null }, { head: B, stop_reason: "superseded" }, { head: C, stop_reason: null }]);
  // B's check still ends: its result is never recorded or posted.
  const late = (await finishCheck(h, atB, { findings: [{ id: "f1", severity: "important", path: "src/a.ts", line: 3, title: "bug", why: "w", evidence: "e" }] })) as { tool?: string }[];
  expect(late.filter((e) => e.tool === "github_pr_review")).toEqual([]);
  expect((await h.db.owner.pool.query(`select count(*)::int as n from ${T}.findings`)).rows).toEqual([{ n: 0 }]);
  expect((await gate(h, C)).reasons.map((r) => r.code)).toEqual(["running"]);
  await finishCheck(h, atC, { findings: [] });
  await postOutcome(h, atC);
  expect((await gate(h, C)).verdict).toBe("pass");
});

test("a push supersedes an opening review still running: it never posts, and the new head gets its own opening review", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  // GitHub takes a review only at the PR's current head, so A's opening review can never post: it is skipped, its box stopped,
  // and B owes the PR's opening review (none was posted), not a push round.
  await deliver(h, event("pull_request.synchronize", B));
  expect(await runs(h)).toEqual([{ head: A, moment: "open", status: "skipped", why: "superseded: a newer head is being reviewed" }, { head: B, moment: "open", status: "running", why: null }]);
  expect((await h.core.store.pool.query("select stop_reason from core.sandboxes where kind = 'check' order by created_at")).rows).toEqual([{ stop_reason: "superseded" }, { stop_reason: null }]);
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
  // Another PR's event runs the starter (that PR gets its own review).
  await deliver(h, event("pull_request.edited", A, { number: 8 }));
  expect((await h.db.owner.pool.query(`select status, why, check_id from ${T}.runs where id = 'queued-1'`)).rows).toEqual([{ status: "skipped", why: "the PR was closed", check_id: null }]);
});

test("stopping a repo skips its queued automatic reviews but leaves a one-off and an already-laid review", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  const [laidRun] = await deliver(h, event("pull_request.opened", A));
  const laid = String((await h.db.owner.pool.query(`select check_id from ${T}.runs where id = $1`, [laidRun])).rows[0]?.check_id);
  // The page's Stop proposes the setting change; the owner's Save applies it.
  const stop = (await tool(h, "code_review_propose", { unwatch: [REPO] }, "owner")) as { ok: { _aidenhq: { settings_change: { value: unknown; base: number }[] } } };
  const [change] = stop.ok._aidenhq.settings_change;
  expect("code" in (await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "setting", key: "code_review" }, value: change?.value, base: change?.base ?? 0 }], "board"))).toBe(false);
  await drain(h);
  // A queued automatic review for the now-stopped repo, and a one-off asked by name on the same repo.
  await h.db.owner.pool.query(`insert into ${T}.runs (id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, created_at) values ('stopped-auto', $1, 7, $2, 'push', 'auto', 'codex', 'm', 'low', true, 'queued', now() - interval '2 minutes'), ('same-repo-oneoff', $1, 7, $2, 'open', 'oneoff', 'codex', 'm', 'low', false, 'queued', now() - interval '1 minute')`, [REPO, B]);
  const checks = async () => Number((await h.core.store.pool.query("select count(*)::int as n from core.sandboxes where kind = 'check'")).rows[0]?.n);
  const before = await checks();
  await settle(h);
  // The automatic run is skipped without a box laid; the one-off starts a box; the review already laid keeps its own.
  expect((await h.db.owner.pool.query(`select status, why, check_id from ${T}.runs where id = 'stopped-auto'`)).rows).toEqual([{ status: "skipped", why: "the repo is no longer reviewed", check_id: null }]);
  expect((await h.db.owner.pool.query(`select status, check_id from ${T}.runs where id = 'same-repo-oneoff'`)).rows).toEqual([{ status: "running", check_id: expect.any(String) }]);
  expect((await h.db.owner.pool.query(`select status, check_id from ${T}.runs where id = $1`, [laidRun])).rows).toEqual([{ status: "running", check_id: laid }]);
  expect(await checks()).toBe(before + 1);
});

test("a PR reopened at the head its close cut short gets that review again", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  await deliver(h, event("pull_request.closed", A));
  expect((await runs(h)).map((r) => r.status)).toEqual(["skipped"]);
  await deliver(h, event("pull_request.reopened", A));
  expect(await runs(h)).toEqual([{ head: A, moment: "open", status: "running", why: null }]);
});

// --- A crash between the kernel starting a run's check and the run recording it must not start a second paid check on reclaim.
test("a reclaim after a crash between checks.run and the record update finds the first check", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  const checks = async () => (await h.core.store.pool.query("select id from core.sandboxes where kind = 'check' order by id")).rows.map((r) => String(r.id));
  const first = await checks();
  expect(first).toHaveLength(1);
  // The crash: the check exists, but the run never recorded it and its claim has gone stale.
  await h.db.owner.pool.query(`update ${T}.runs set check_id = null, check_hash = null, status = 'running', started_at = now() - interval '20 minutes'`);
  await deliver(h, event("pull_request.opened", A));
  expect(await checks()).toEqual(first);
  expect((await h.db.owner.pool.query(`select check_id from ${T}.runs`)).rows.map((r) => r.check_id)).toEqual(first);
});

// --- Code review's waits past their bound: each its own incident for the fleet's settler, raised once a tick, never again for the same episode, and resolved only on observed progress.
/** This module's incidents of PR 7, as the kernel keeps them: one task per cause. */
const incidents = async () => (await h.core.store.pool.query("select substr(m.marker, length('incident:code-review|') + 1) as cause, t.status from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker like 'incident:code-review|pr:acme/app/7:%' order by m.marker")).rows as { cause: string; status: string }[];
const open = async () => (await incidents()).filter((i) => i.status === "open").map((i) => i.cause);

test("a review waiting past its bound raises one incident, a replay raises nothing, and progress resolves it", async () => {
  h = await fresh({ code_review: STUCK }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await newRuns(h);
  const run = String((await h.db.owner.pool.query(`select id from ${T}.runs where status = 'running' and check_id is not null`)).rows[0]?.id);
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
  await settle(h);
  expect((await h.db.owner.pool.query(`select 1 from ${T}.runs where posted = 'posted'`)).rowCount).toBe(1);
  await tick(h);
  expect(await open()).toEqual([]);
  expect(await incidents()).toEqual([{ cause: "pr:acme/app/7:review-open", status: "done" }]);
});

test("a stuck review's incident is resolved when the PR's head moves on", async () => {
  h = await fresh({ code_review: STUCK }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
  await newRuns(h);
  await h.db.owner.pool.query(`update ${T}.runs set started_at = now() - interval '5 hours', created_at = now() - interval '5 hours'`);
  await tick(h);
  expect(await open()).toEqual(["pr:acme/app/7:review-open"]);
  await deliverPr(h, [event("pull_request.synchronize", B)]);
  await workPass(h);
  await tick(h);
  expect(await open()).toEqual([]);
});

test("a review one reviewer posted does not hide the wait of another mandatory reviewer", async () => {
  const two = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { standard: { push_rounds: 1, on_open: [GATE, { ...GATE, model: "m/second" }] } } }] };
  h = await fresh({ code_review: two }, [{ filename: "src/a.ts", additions: 20, deletions: 5 }]);
  await deliverPr(h, [event("pull_request.opened", A)]);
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
  await deliverPr(h, [event("pull_request.opened", A)]);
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

// --- A stored tier read under an older config stamp must be re-read at its head, not left answering classifying for ever.
test("a stale tier stamp at an open PR's head is marked due and re-read on the tick", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  const stamp = String((await h.db.owner.pool.query(`select tier_config from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows[0]?.tier_config);
  // The rules hash an earlier deploy wrote: no PR event, no settings change and no status drift mark this head.
  await h.db.owner.pool.query(`update ${T}.prs set tier_config = 'old-rules:owner' where repo = $1 and number = 7`, [REPO]);
  expect((await gate(h, A)).reasons.map((r) => r.code)).toEqual(["not_started"]);
  // The tick's sweep marks the head due and takes its old success down; its continuation pass reclassifies it at that same head.
  const effects = (await tick(h)) as { tool?: string; args?: { state?: string } }[];
  expect(effects.filter((e) => e.tool === "github_commit_status" && e.args?.state === "pending")).toHaveLength(1);
  await settle(h);
  const row = (await h.db.owner.pool.query(`select tier, tier_config from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows[0];
  expect(row?.tier).toBe("standard");
  expect(row?.tier_config).toBe(stamp);
  expect((await gate(h, A)).reasons.map((r) => r.code)).toEqual(["running"]);
});

test("a stale tier stamp whose re-read keeps failing writes the error status after its attempts", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  await h.db.owner.pool.query(`update ${T}.prs set tier_config = 'old-rules:owner' where repo = $1 and number = 7`, [REPO]);
  await setFilesFail(h, true);
  await tick(h);
  await settle(h);
  const filed: unknown[] = [];
  for (let n = 0; n < 8; n++) {
    await h.db.owner.pool.query(`update ${T}.due set ready_at = now()`);
    filed.push(...(await settle(h)));
  }
  const errors = (filed as { tool?: string; args?: { state?: string; description?: string } }[]).filter((e) => e.tool === "github_commit_status" && e.args?.state === "error");
  expect(errors).toHaveLength(1);
  expect(errors[0]?.args?.description).toContain("could not run");
  expect((await h.db.owner.pool.query(`select 1 from ${T}.due where repo = $1 and number = 7`, [REPO])).rowCount).toBe(0);
  // A later tick does not sweep the given-up head back in.
  await tick(h);
  expect((await h.db.owner.pool.query(`select 1 from ${T}.due where repo = $1 and number = 7`, [REPO])).rowCount).toBe(0);
});

test("a stale head the repo does not gate stops being swept after its attempts fail", async () => {
  const none = { push_rounds: 0, on_open: [], on_push: [] };
  const ungated = { repos: [{ repo: REPO, rules: [{ tier: "standard" }], by_tier: { trivial: none, standard: none, sensitive: none } }] };
  h = await fresh({ code_review: ungated }, FILES);
  await deliver(h, event("pull_request.opened", A));
  await h.db.owner.pool.query(`update ${T}.prs set tier_config = 'old-rules:owner' where repo = $1 and number = 7`, [REPO]);
  await setFilesFail(h, true);
  const swept = (await tick(h)) as { tool?: string; args?: { state?: string } }[];
  // No status is ever sent for an ungated repo: recording one would drift every snapshot against a status that never exists.
  expect(swept.filter((e) => e.tool === "github_commit_status" && e.args?.state === "pending")).toEqual([]);
  expect((await h.db.owner.pool.query(`select state from ${T}.status_set where repo = $1 and number = 7`, [REPO])).rows).toEqual([]);
  await settle(h);
  for (let n = 0; n < 8; n++) {
    await h.db.owner.pool.query(`update ${T}.due set ready_at = now()`);
    await settle(h);
  }
  expect((await h.db.owner.pool.query(`select tier_head from ${T}.prs where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ tier_head: null }]);
  // No error status is owed on an ungated repo, but the failed head is not swept back in either.
  await tick(h);
  expect((await h.db.owner.pool.query(`select 1 from ${T}.due where repo = $1 and number = 7`, [REPO])).rowCount).toBe(0);
});

test("a stale tier stamp's pending status GitHub refused is sent again on the next tick", async () => {
  h = await fresh(watched({ push_rounds: 1 }), FILES);
  await deliver(h, event("pull_request.opened", A));
  await h.db.owner.pool.query(`update ${T}.prs set tier_config = 'old-rules:owner' where repo = $1 and number = 7`, [REPO]);
  await setFilesFail(h, true);
  const pending = async () => ((await tick(h)) as { tool?: string; args?: { state?: string } }[]).filter((e) => e.tool === "github_commit_status" && e.args?.state === "pending");
  expect(await pending()).toHaveLength(1);
  // GitHub refuses it: `status_set` still says pending, and classification keeps failing through its backoff.
  await callOutcome(h, { ref: `status:${REPO}#7`, connection: "github", tool: "github_commit_status", outcome: "refused", why: "the vendor refused the write: 422" });
  expect((await h.db.owner.pool.query(`select state from ${T}.status_set where repo = $1 and number = 7`, [REPO])).rows).toEqual([{ state: "pending" }]);
  // The next sweep owes it again, so the old success cannot stand while the tier is read.
  expect(await pending()).toHaveLength(1);
});

