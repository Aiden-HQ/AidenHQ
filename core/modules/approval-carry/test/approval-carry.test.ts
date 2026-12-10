import { expect, setDefaultTimeout, test } from "bun:test";
import { contextFile } from "../src/evaluate.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { approvalCarryWorld, REPO, sha, type ApprovalCarryWorld } from "./world.ts";

setDefaultTimeout(60_000);
// One world for the file, emptied before each journey (PR 7 throughout).
const fresh = sharedWorld(approvalCarryWorld, (w) => w.reset());
let h: ApprovalCarryWorld;

const A = sha("a"), H = sha("b"), H2 = sha("c"), M = sha("1"), B1 = sha("2");
const CONTEXT = "aidenhq/approval-holds";
const OBSERVE = "aidenhq/approval-holds (observe)";
const MODEL = "~test/judge";
const rows = async (x: ApprovalCarryWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;

/** The PR (number 7) with one approval at A. A push to `head` after it is an ordinary one: A is an ancestor, the base never moved past B1. */
async function open(mode: "observe" | "enforce" = "enforce", head = H) {
  h = await fresh();
  await h.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode, model: MODEL } } });
  await h.baseAt("main");
  await h.reviews([{ id: 1, commit: A }]);
  await h.compare({ [`main>${A}`]: { status: "ahead", merge_base: M }, [`${A}>${head}`]: { status: head === A ? "identical" : "ahead", merge_base: A }, [`main>${head}`]: { status: "ahead", merge_base: B1 } });
  await h.pr({ head });
  return h;
}
const push = (x: ApprovalCarryWorld, head = H) => x.github("pull_request.synchronize", { number: 7, head, base_ref: "main" });
const run = (name = CONTEXT) => (e: { args?: Record<string, unknown> }) => e.args?.name === name;
const check = (conclusion: string | null, sha: string, extra: Record<string, unknown> = {}) => expect.objectContaining({ kind: "call", connection: "github_checker", tool: "checker_check_run", args: expect.objectContaining({ repo: REPO, sha, conclusion, ...extra }) });

test("a repo that is not enabled posts nothing", async () => {
  h = await fresh();
  await h.baseAt("main");
  await h.reviews([{ id: 1, commit: A }]);
  await h.pr({ head: A });
  expect(await push(h, A)).toEqual([]);
  expect(h.posts()).toEqual([]);
});

test("a head equal to the approved commit passes at once, with no judge run", async () => {
  const x = await open("enforce", A);
  expect(await push(x, A)).toEqual([check("success", A, { name: CONTEXT })]);
  expect(await x.runs()).toEqual([]);
});

test("a push after the approval starts one judge run, then passes when it rates the change the same intent", async () => {
  const x = await open();
  expect(await push(x)).toEqual([check(null, H, { name: CONTEXT })]);
  const [started, ...more] = await x.runs();
  expect(more).toEqual([]);
  expect(started?.spec).toEqual({ approved: A, base_merged: B1, approved_base: M, model: MODEL, context: expect.stringMatching(/^[0-9a-f]{64}$/) });
  // The same event again starts nothing twice.
  expect(await push(x)).toEqual([]);
  expect((await x.runs()).length).toBe(1);
  const done = await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "renumbered the migration", model: "fake-judge" });
  expect(done).toEqual([check("success", H, { name: CONTEXT, summary: expect.stringContaining("maya") })]);
  const summary = String(done[0]?.args?.summary);
  for (const word of [A.slice(0, 12), "same_intent", "renumbered the migration", "fake-judge", H.slice(0, 12), B1.slice(0, 12), MODEL]) expect(summary).toContain(word);
});

test("a change that is different fails with what needs a person, and nobody is asked on the module's own", async () => {
  const x = await open();
  await push(x);
  const done = await x.finishJudge({ kind: "rated", rating: "different", reason: "new endpoint", change: "adds POST /export", model: "m" });
  expect(done).toEqual([check("failure", H, { title: "a change since maya's approval needs a person: adds POST /export" })]);
  expect((await rows(x, `select reason, uncovered from "mod_approval_carry".verdicts order by at desc limit 1`))[0]).toMatchObject({ reason: "substantive", uncovered: ["1"] });
  expect(x.posts().filter((e) => e.tool === "checker_request_reviewers" || e.tool === "checker_dismiss_review")).toEqual([]);
});

test("a judge error fails the check as an outage and never passes", async () => {
  const x = await open();
  await push(x);
  const done = await x.finishJudge({ kind: "error", why: "the model timed out" });
  expect(done).toEqual([check("failure", H, { title: expect.stringContaining("could not rate the change") })]);
  expect((await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "r", model: "m" }).catch(() => "none"))).toBe("none");
});

test("a judge result that arrives after the head moved passes neither head", async () => {
  const x = await open();
  await push(x);
  await x.compare({ [`${A}>${H2}`]: { status: "ahead", merge_base: A }, [`main>${H2}`]: { status: "ahead", merge_base: B1 } });
  await x.pr({ head: H2 });
  const done = await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "r", model: "m" });
  // The result is recorded for H, and H2 is rated on its own run: pending, never inheriting the pass.
  expect(done).toEqual([check(null, H2, { name: CONTEXT })]);
  expect(x.posts().filter((e) => e.args?.conclusion === "success")).toEqual([]);
  expect((await x.runs()).length).toBe(2);
});

test("a retarget fails without a judge run, even when it happened before the first poll", async () => {
  const x = await open("enforce", A);
  expect(await push(x, A)).toEqual([check("success", A)]);
  await x.pr({ head: A, base_ref: "release" });
  await x.compare({ [`release>${A}`]: { status: "ahead", merge_base: M } });
  expect(await x.github("pull_request.edited", { number: 7, changed: "base", base_ref: "release", base_ref_before: "main" })).toEqual([check("failure", A, { title: expect.stringContaining("retargeted") })]);
  // First seen after the retarget: the baseline holds the base at the review's time (from the timeline), so it still fails.
  const y = await open("enforce", A);
  await y.pr({ head: A, base_ref: "release" });
  await y.compare({ [`release>${A}`]: { status: "ahead", merge_base: M } });
  expect(await push(y, A)).toEqual([check("failure", A, { title: expect.stringContaining("retargeted") })]);
  expect(await y.runs()).toEqual([]);
});

test("each approval keeps its own baseline, and the check passes only when every one is covered", async () => {
  const x = await open();
  const A2 = sha("d"), M2 = sha("3");
  await x.reviews([{ id: 1, commit: A }, { id: 2, reviewer: "raj", commit: A2 }]);
  await x.compare({ [`main>${A2}`]: { status: "ahead", merge_base: M2 }, [`${A2}>${H}`]: { status: "ahead", merge_base: A2 } });
  await push(x);
  expect((await x.runs()).map((r) => r.spec.approved).sort()).toEqual([A, A2].sort());
  expect((await rows(x, `select review_id, commit, approved_base from "mod_approval_carry".baseline order by review_id`)).map((r) => [r.commit, r.approved_base])).toEqual([[A, M], [A2, M2]]);
  const first = await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "r", model: "m" });
  expect(first).toEqual([check(null, H)]);
  expect(await x.finishJudge({ kind: "rated", rating: "trivial", reason: "r", model: "m" })).toEqual([check("success", H)]);
});

/** The feed's snapshot of the repo: PR 7 at `head` (reviews digest `reviews`), read at `at`. */
const snapshot = (x: ApprovalCarryWorld, head: string, o: { at?: string; reviews?: string; prs?: number[] } = {}) =>
  x.github("github.pr_state", { v: 1, reason: "heartbeat", fingerprint: "f", at: o.at ?? new Date().toISOString(), default_branch: "main", default_tip: B1, prs: (o.prs ?? [7]).map((number) => ({ number, head, base_ref: "main", draft: false, fork: false, author: "dev", author_kind: "owner", labels: [], reviews: o.reviews ?? "r1", checks: { state: "none", failed: [] }, statuses: {} })) });
const due = { kind: "emit", event: "approval_carry.due", body: {} };
const drain = (x: ApprovalCarryWorld) => x.deliver("on_due", "approval_carry.due", {});
const dueRows = async (x: ApprovalCarryWorld) => (await rows(x, `select number, head, tries, next_at <= now() as now from "mod_approval_carry".due order by number`)).map((r) => [r.number, r.head, r.tries, r.now]);

test("a judge outage is judged again on a later snapshot once due, waiting longer each time, with no attempt cap", async () => {
  const x = await open();
  await push(x);
  await x.finishJudge({ kind: "error", why: "the model timed out" });
  // The snapshot only marks it due (no GitHub read in the handler) and owes one due pass.
  expect(await snapshot(x, H)).toEqual([expect.objectContaining(due)]);
  expect(await drain(x)).toEqual([check(null, H)]);
  expect((await rows(x, `select attempt, state from "mod_approval_carry".ratings order by attempt`)).map((r) => [r.attempt, r.state])).toEqual([[1, "failed"], [2, "running"]]);
  // Still pending: it waits (5 minutes), so the next snapshot owes nothing yet.
  expect(await dueRows(x)).toEqual([[7, H, 1, false]]);
  expect(await snapshot(x, H)).toEqual([]);
  await x.finishJudge({ kind: "error", why: "the model timed out again" });
  // Once due, the third attempt; the wait doubles.
  await x.db.owner.pool.query(`update "mod_approval_carry".due set next_at = now() - interval '1 second'`);
  expect(await snapshot(x, H)).toEqual([expect.objectContaining(due)]);
  expect(await drain(x)).toEqual([check(null, H)]);
  expect((await rows(x, `select extract(epoch from next_at - now()) > 500 as doubled, tries from "mod_approval_carry".due`))).toEqual([{ doubled: true, tries: 2 }]);
  expect(await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "r", model: "m" })).toEqual([check("success", H)]);
  await x.db.owner.pool.query(`update "mod_approval_carry".due set next_at = now() - interval '1 second'`);
  await drain(x);
  // Judged: the PR is no longer due, and an unchanged snapshot owes nothing.
  expect(await dueRows(x)).toEqual([]);
  expect(await snapshot(x, H)).toEqual([]);
});

test("a push, retarget or review whose event was missed is judged on the next snapshot", async () => {
  const x = await open();
  await push(x);
  await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "r", model: "m" });
  expect(await snapshot(x, H)).toEqual([expect.objectContaining(due)]);
  await drain(x);
  expect(await snapshot(x, H)).toEqual([]);
  // The PR moved to H2 and no synchronize reached the module.
  await x.compare({ [`${A}>${H2}`]: { status: "ahead", merge_base: A }, [`main>${H2}`]: { status: "ahead", merge_base: B1 } });
  await x.pr({ head: H2 });
  expect(await snapshot(x, H2)).toEqual([expect.objectContaining(due)]);
  expect(await drain(x)).toEqual([check(null, H2)]);
  // A review changed at the same head (a dismissal) is drift too; a closed PR's due row goes.
  await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "r", model: "m" });
  await x.db.owner.pool.query(`update "mod_approval_carry".due set next_at = now() - interval '1 second'`);
  await drain(x);
  expect(await snapshot(x, H2, { reviews: "r2" })).toEqual([expect.objectContaining(due)]);
  expect(await snapshot(x, H2, { prs: [] })).toEqual([]);
  expect(await dueRows(x)).toEqual([]);
});

test("a judge result whose finish event was missed is shown first on the next snapshot, then the clock runs again", async () => {
  const x = await open();
  await push(x);
  await x.finishJudge({ kind: "error", why: "the model timed out" }, { missed: true });
  expect(await snapshot(x, H)).toEqual([expect.objectContaining(due)]);
  // The recovered outage is posted without starting another run.
  const shown = await drain(x);
  expect(shown).toEqual([check("failure", H, { summary: expect.stringContaining("the model timed out") }), expect.objectContaining(due)]);
  expect((await rows(x, `select attempt, state from "mod_approval_carry".ratings order by attempt`)).map((r) => [r.attempt, r.state])).toEqual([[1, "failed"]]);
  // The next pass, at once, starts the second attempt.
  await drain(x);
  expect((await rows(x, `select attempt, state from "mod_approval_carry".ratings order by attempt`)).map((r) => [r.attempt, r.state])).toEqual([[1, "failed"], [2, "running"]]);
});

test("a database error judging one PR undoes only its own work: it backs off and the due pass judges the next", async () => {
  const x = await open("enforce", A);
  await x.pr({ head: A }, 8);
  await x.reviews([{ id: 2, commit: A }], 8);
  await x.openPrs([{ number: 7, head: A }, { number: 8, head: A }]);
  // Storing PR 7's verdict fails in the database (as a statement timeout or a deadlock would).
  await x.db.owner.pool.query(`alter table "mod_approval_carry".verdicts add constraint fail_seven check (number <> 7) not valid`);
  try {
  expect(await snapshot(x, A, { prs: [7, 8] })).toEqual([expect.objectContaining(due)]);
  // PR 7 first: its judging rolls back, its backoff is still written, and the pass asks for the next.
  expect(await drain(x)).toEqual([expect.objectContaining(due)]);
  expect(await dueRows(x)).toEqual([[7, A, 1, false], [8, A, 0, true]]);
  // The next pass judges PR 8.
  expect(await drain(x)).toEqual([expect.objectContaining({ tool: "checker_check_run", args: expect.objectContaining({ sha: A, conclusion: "success" }) })]);
  expect(await dueRows(x)).toEqual([[7, A, 1, false]]);
  } finally {
    // The world is shared by the file: the constraint goes with this test.
    await x.db.owner.pool.query(`alter table "mod_approval_carry".verdicts drop constraint fail_seven`);
  }
});

test("opening the board page judges nothing again", async () => {
  const x = await open();
  await push(x);
  await x.finishJudge({ kind: "error", why: "the model timed out" });
  const before = (await x.runs()).length;
  await x.openPrs([{ number: 7, head: H }]);
  await x.tool("approval_carry_overview", {});
  await x.deliver("on_core", "settings.changed", { revision: "r", keys: [] });
  expect((await x.runs()).length).toBe(before);
});

test("a force-push fails without a judge run", async () => {
  const x = await open();
  await x.compare({ [`${A}>${H}`]: { status: "diverged", merge_base: M } });
  expect(await push(x)).toEqual([check("failure", H, { title: expect.stringContaining("force-pushed") })]);
  expect(await x.runs()).toEqual([]);
});

test("observe mode posts a neutral check under its own context and changes nothing", async () => {
  const x = await open("observe");
  expect(await push(x)).toEqual([check(null, H, { name: OBSERVE })]);
  const done = await x.finishJudge({ kind: "rated", rating: "different", reason: "new endpoint", change: "adds POST /export", model: "judge-m" });
  expect(done).toEqual([check("neutral", H, { name: OBSERVE, summary: expect.stringContaining("Enforce would have said: failure") })]);
  expect(x.posts().filter(run(CONTEXT))).toEqual([]);
  expect(x.posts().filter((e) => e.tool !== "checker_check_run")).toEqual([]);
  // The rating is kept with its model for tuning, beside what the approver did next.
  await x.reviews([{ id: 1, commit: A }, { id: 2, commit: H, state: "APPROVED", at: "2026-12-07T11:00:00Z" }]);
  await x.github("pull_request_review.submitted", { number: 7, state: "APPROVED", head: H }, { author: "maya" });
  expect(await rows(x, `select r.result->>'rating' as rating, r.result->>'model' as model, o.next_state, o.by from "mod_approval_carry".outcomes o join "mod_approval_carry".ratings r on r.id = o.rating_id`)).toEqual([{ rating: "different", model: "judge-m", next_state: "re-approved", by: "maya" }]);
});

test("a review's outcome is recorded while the checker App is missing", async () => {
  const x = await open("observe");
  await push(x);
  await x.finishJudge({ kind: "rated", rating: "different", reason: "new endpoint", model: "judge-m" });
  // The App is missing, so judging is paused: a review is not read again or checked, but its outcome needs no App read.
  await x.db.owner.pool.query(`insert into "mod_approval_carry".needs_app (repo, retry_at) values ($1, now() + interval '1 hour')`, [REPO]);
  expect(await x.github("pull_request_review.submitted", { number: 7, state: "APPROVED", head: H }, { author: "maya" })).toEqual([]);
  expect(await rows(x, `select o.next_state, o.by from "mod_approval_carry".outcomes o join "mod_approval_carry".ratings r on r.id = o.rating_id`)).toEqual([{ next_state: "re-approved", by: "maya" }]);
});

test("a replayed event returns the same effects", async () => {
  const x = await open();
  const first = await x.github("pull_request.synchronize", { number: 7, head: H, base_ref: "main" }, { position: "5000" });
  expect(await x.github("pull_request.synchronize", { number: 7, head: H, base_ref: "main" }, { position: "5000" })).toEqual(first);
});

test("enabling a repo, or switching it to enforce, judges its open PRs at once", async () => {
  const x = await open("observe", A);
  await x.openPrs([{ number: 7, head: A }]);
  const changed = () => x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] });
  // The handler only records what is owed; the due pass judges.
  expect(await changed()).toEqual([expect.objectContaining(due)]);
  expect(await drain(x)).toEqual([check("neutral", A, { name: OBSERVE })]);
  // Nothing changed: no second pass.
  expect(await changed()).toEqual([]);
  await x.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode: "enforce", model: MODEL } } });
  expect(await changed()).toEqual([expect.objectContaining(due)]);
  expect(await drain(x)).toEqual([check("success", A, { name: CONTEXT })]);
  // A settings change whose delivery was skipped is caught up by the next feed event.
  await x.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode: "observe", model: MODEL } } });
  expect(await snapshot(x, A)).toEqual([expect.objectContaining(due)]);
  expect(await drain(x)).toEqual([check("neutral", A, { name: OBSERVE })]);
});

test("the base moving under an unchanged head leaves the verdict, and no new run", async () => {
  const x = await open();
  await push(x);
  await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "r", model: "m" });
  // The live base tip moved; the head still contains B1, so the binding and the rating are the same.
  await x.compare({ [`main>${A}`]: { status: "ahead", merge_base: M } });
  expect(await x.github("pull_request.edited", { number: 7, changed: "base", base_ref: "main", base_ref_before: "main" })).toEqual([]);
  expect((await x.runs()).length).toBe(1);
});

const events = async (x: ApprovalCarryWorld, kind: string) => (await x.db.owner.pool.query("select body from events.log where kind = $1 order by position", [kind])).rows.map((r) => r.body);

test("approval_carry_verify passes a matching stored pass, and a binding that changed fails and asks to be judged again", async () => {
  const x = await open("enforce", A);
  await push(x, A);
  expect(await x.tool("approval_carry_verify", { repo: REPO, number: 7, head: A })).toEqual({ pass: true, why: "ok" });
  // A retarget leaves the stored pass bound to the old target: nothing passes, and the check is judged again.
  await x.pr({ head: A, base_ref: "release" });
  await x.compare({ [`release>${A}`]: { status: "ahead", merge_base: M } });
  expect(await x.tool("approval_carry_verify", { repo: REPO, number: 7, head: A })).toMatchObject({ pass: false });
  expect(await events(x, "approval_carry.reevaluate_requested")).toEqual([{ resource: REPO, data: { repo: REPO, number: 7 } }]);
  expect(await x.deliver("on_own", "approval_carry.reevaluate_requested", { resource: REPO, data: { repo: REPO, number: 7 } })).toEqual([check("failure", A, { title: expect.stringContaining("retargeted") })]);
  // Observe never gates.
  await x.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode: "observe", model: MODEL } } });
  expect(await x.tool("approval_carry_verify", { repo: REPO, number: 7, head: A })).toEqual({ pass: true, why: "observe" });
});

/** PR 8 beside PR 7, each at its approved head: 7 passes, 8 holds whatever `reviews` says. */
async function queue(mode: "observe" | "enforce" = "enforce") {
  const x = await open(mode, A);
  const A8 = sha("e");
  await x.pr({ head: A8 }, 8);
  await x.reviews([{ id: 11, commit: A8 }], 8);
  await x.compare({ [`main>${A8}`]: { status: "ahead", merge_base: M } });
  await push(x, A);
  await x.github("pull_request.synchronize", { number: 8, head: A8, base_ref: "main" });
  return { x, A8, G: sha("f"), group: (prs: { number: number; head: string }[], G = sha("f")) => x.github("merge_group.checks_requested", { head: G, base_ref: "main", prs }) };
}

test("a merge group passes on its commit only when every member holds a current pass at its queued head", async () => {
  const { x, A8, G, group } = await queue();
  expect(await group([{ number: 7, head: A }, { number: 8, head: A8 }])).toEqual([check("success", G, { name: CONTEXT })]);
  // A member queued at a head other than the one its pass was for fails the group.
  expect(await group([{ number: 7, head: A }, { number: 8, head: sha("9") }], sha("0"))).toEqual([check("failure", sha("0"), { title: expect.stringContaining("#8") })]);
  // A member with no approval fails it too.
  await x.reviews([], 8);
  await x.github("pull_request_review.dismissed", { number: 8, review_id: 11, reviewer: "maya", head: A8 });
  expect((await group([{ number: 7, head: A }, { number: 8, head: A8 }], sha("1")))[0]).toEqual(check("failure", sha("1")));
});

test("in observe a merge group is neutral on the observe context", async () => {
  const { A8, G, group } = await queue("observe");
  expect(await group([{ number: 7, head: A }, { number: 8, head: A8 }])).toEqual([check("neutral", G, { name: OBSERVE })]);
});

test("an active group is checked again when a member's verdict changes, and a closed group is not", async () => {
  const { x, A8, G, group } = await queue();
  const H8 = sha("7");
  // Member 8 moves to a pushed head that needs the judge: the group waits, then follows the verdict, with no new feed event.
  await x.pr({ head: H8 }, 8);
  await x.compare({ [`${sha("e")}>${H8}`]: { status: "ahead", merge_base: A8 }, [`main>${H8}`]: { status: "ahead", merge_base: B1 } });
  await x.github("pull_request.synchronize", { number: 8, head: H8, base_ref: "main" });
  expect(await group([{ number: 7, head: A }, { number: 8, head: H8 }])).toEqual([check(null, G, { name: CONTEXT })]);
  const passed = await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "r", model: "m" });
  expect(passed).toEqual([check("success", H8), check("success", G, { name: CONTEXT })]);
  // A pass turning into a failure turns the group's check to failure.
  await x.reviews([{ id: 11, commit: A8, state: "CHANGES_REQUESTED" }], 8);
  const failed = await x.github("pull_request_review.submitted", { number: 8, state: "CHANGES_REQUESTED", head: H8 }, { author: "maya" });
  expect(failed).toEqual([check("failure", H8), check("failure", G)]);
  // The queue rebuilt the group: the old commit is closed, and a later change posts nothing on it.
  await x.github("merge_group.closed", { head: G });
  await x.reviews([{ id: 11, commit: A8, state: "APPROVED" }], 8);
  expect((await x.github("pull_request_review.submitted", { number: 8, state: "APPROVED", head: H8 }, { author: "maya" })).filter((e) => e.args?.sha === G)).toEqual([]);
});

test("approval_carry_dismiss refuses in observe and while the check passes, and otherwise dismisses exactly the uncovered approvals", async () => {
  const x = await open("enforce", A);
  await push(x, A);
  await expect(x.tool("approval_carry_dismiss", { repo: REPO, number: 7, head: A })).rejects.toThrow(/nothing to dismiss/);
  await x.compare({ [`${A}>${H}`]: { status: "diverged", merge_base: M }, [`main>${H}`]: { status: "ahead", merge_base: B1 } });
  await x.pr({ head: H });
  await push(x, H);
  expect(await x.tool("approval_carry_dismiss", { repo: REPO, number: 7, head: H })).toEqual({ requested: [1] });
  const [asked] = await events(x, "approval_carry.dismiss_requested");
  expect(asked).toEqual({ resource: REPO, data: { repo: REPO, number: 7, head: H, review_ids: [1] } });
  const effects = await x.deliver("on_own", "approval_carry.dismiss_requested", asked);
  expect(effects).toEqual([
    expect.objectContaining({ tool: "checker_dismiss_review", args: expect.objectContaining({ repo: REPO, number: 7, review_id: 1, head: H }) }),
    expect.objectContaining({ tool: "checker_request_reviewers", args: { repo: REPO, number: 7, reviewers: ["maya"] } }),
  ]);
  await x.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode: "observe", model: MODEL } } });
  await expect(x.tool("approval_carry_dismiss", { repo: REPO, number: 7, head: H })).rejects.toThrow(/observe/);
});

test("dismissals asked for while the checker App is gone are kept together, not retried, and applied once the App is back", async () => {
  const x = await open("enforce", A);
  await x.reviews([{ id: 1, commit: A }, { id: 2, reviewer: "raj", commit: A }]);
  await x.compare({ [`${A}>${H}`]: { status: "diverged", merge_base: M }, [`main>${H}`]: { status: "ahead", merge_base: B1 } });
  await x.pr({ head: H });
  await push(x, H);
  // The App is removed: each dismissal finishes instead of stalling, and both asks are kept on the one row.
  await x.db.owner.pool.query(`insert into mod_github.answers (k, v) values ('pr:7', '"app_required"') on conflict (k) do update set v = excluded.v`);
  for (const id of [1, 2]) {
    const asked = { resource: REPO, data: { repo: REPO, number: 7, head: H, review_ids: [id] } };
    expect(await x.deliver("on_own", "approval_carry.dismiss_requested", asked, `dismiss-${id}`)).toEqual([]);
  }
  expect(await rows(x, `select repo from "mod_approval_carry".needs_app`)).toEqual([{ repo: REPO }]);
  expect(await rows(x, `select repo, number, head, review_ids::text[] as review_ids from "mod_approval_carry".pending_dismissals`)).toEqual([{ repo: REPO, number: 7, head: H, review_ids: ["1", "2"] }]);
  // The App is back: the hourly settings pass applies both kept dismissals and asks their reviewers again.
  await x.pr({ head: H });
  await x.openPrs([{ number: 7, head: H }]);
  await x.db.owner.pool.query(`update "mod_approval_carry".needs_app set retry_at = now() - interval '1 minute'`);
  expect(await x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] })).toEqual([expect.objectContaining(due)]);
  const applied = [...(await drain(x)), ...(await drain(x))];
  expect(applied).toContainEqual(expect.objectContaining({ tool: "checker_dismiss_review", args: expect.objectContaining({ repo: REPO, number: 7, review_id: 1, head: H }) }));
  expect(applied).toContainEqual(expect.objectContaining({ tool: "checker_dismiss_review", args: expect.objectContaining({ repo: REPO, number: 7, review_id: 2, head: H }) }));
  expect(applied).toContainEqual(expect.objectContaining({ tool: "checker_request_reviewers", args: { repo: REPO, number: 7, reviewers: ["maya", "raj"] } }));
  expect(await rows(x, `select repo from "mod_approval_carry".pending_dismissals`)).toEqual([]);
  expect(await rows(x, `select repo from "mod_approval_carry".needs_app`)).toEqual([]);
});

test("a repo the checker App is not installed on is recorded once, not retried on every event, and resumes when the App is installed", async () => {
  const x = await open("observe", A);
  await x.openPrs("app_required");
  const reads = () => rows(x, `select count(*)::int as n from "mod_approval_carry".needs_app`);
  expect(await x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] })).toEqual([]);
  expect(await reads()).toEqual([{ n: 1 }]);
  // Later events skip the repo: no read, no failure, nothing due.
  expect(await snapshot(x, A)).toEqual([]);
  expect(await push(x)).toEqual([]);
  expect(await dueRows(x)).toEqual([]);
  // A merge group is only noted meanwhile (it is never re-sent); it is checked once the App works.
  const G = sha("f");
  expect(await x.github("merge_group.checks_requested", { head: G, base_ref: "main", prs: [{ number: 7, head: A }] })).toEqual([]);
  expect(await rows(x, `select active from "mod_approval_carry".groups`)).toEqual([{ active: true }]);
  // The page says so, with no PRs read.
  expect(await x.tool("approval_carry_overview", {})).toMatchObject({ repos: [{ repo: REPO, prs: [], needs_app: true }] });
  // Still not installed an hour on: recorded again, quietly.
  await x.db.owner.pool.query(`update "mod_approval_carry".needs_app set retry_at = now() - interval '1 minute'`);
  expect(await snapshot(x, A)).toEqual([]);
  expect(await rows(x, `select retry_at > now() as later from "mod_approval_carry".needs_app`)).toEqual([{ later: true }]);
  // Installed: the next check after the hour judges the open PRs and clears the record.
  await x.openPrs([{ number: 7, head: A }]);
  await x.db.owner.pool.query(`update "mod_approval_carry".needs_app set retry_at = now() - interval '1 minute'`);
  expect(await snapshot(x, A)).toEqual([expect.objectContaining(due)]);
  // The App works: the record clears at once and the due pass judges the PR, then the group noted meanwhile.
  expect(await reads()).toEqual([{ n: 0 }]);
  const resumed = [...(await drain(x)), ...(await drain(x))];
  expect(resumed).toContainEqual(check("neutral", A, { name: OBSERVE }));
  expect(resumed).toContainEqual(check("neutral", G, { name: OBSERVE }));
});

test("the checker App removed after a repo was judged is recorded on the next PR event, merge group or due pass, never retried", async () => {
  const x = await open("observe", A);
  await x.openPrs([{ number: 7, head: A }]);
  await x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] });
  // The App is removed: every read is refused.
  await x.openPrs("app_required");
  await x.db.owner.pool.query(`insert into mod_github.answers (k, v) values ('pr:7', '"app_required"') on conflict (k) do update set v = excluded.v`);
  const gone = () => rows(x, `select repo from "mod_approval_carry".needs_app`);
  expect(await gone()).toEqual([]);
  expect(await push(x, H)).toEqual([]);
  expect(await gone()).toEqual([{ repo: REPO }]);
  // Later events for it are skipped; the repo keeps its record until the hourly look finds the App back.
  expect(await push(x, H2)).toEqual([]);
  expect(await x.github("merge_group.checks_requested", { head: sha("f"), base_ref: "main", prs: [{ number: 7, head: H2 }] })).toEqual([]);
  expect(await gone()).toEqual([{ repo: REPO }]);
});

test("the page shows each enabled repo's PRs with their verdicts, and the configure tool only proposes a setting change", async () => {
  const x = await open("enforce", A);
  await push(x, A);
  await x.openPrs([{ number: 7, head: A }]);
  const served = await x.host.workers.invoke("approval-carry", "page:approval-carry", {}, 20_000, {});
  expect("ok" in served ? JSON.stringify(served.value) : "").toContain("/*kit:css*/");
  expect(await x.tool("approval_carry_overview", {})).toEqual({ problems: [], repos: [{ repo: REPO, mode: "enforce", model: MODEL, needs_app: false, prs: [{ number: 7, head: A, verdict: { conclusion: "success", reason: "ok", title: expect.any(String), uncovered: [] } }] }] });
  expect(await x.tool("approval_carry_configure", { repo: REPO, mode: "observe" })).toEqual({ changes: [`set ${REPO}`], _aidenhq: { settings_change: [{ kind: "setting", key: "approval_carry", value: { repos: { [REPO]: { enabled: true, mode: "observe", model: MODEL } } }, base: expect.any(Number) }] } });
});

test("the tools take a repository or a pull request as the full address people paste", async () => {
  const x = await open("enforce", A);
  await push(x, A);
  const url = `https://github.com/${REPO}/pull/7/`;
  expect(await x.tool("approval_carry_status", { repo: url })).toEqual(await x.tool("approval_carry_status", { repo: REPO, number: 7 }));
  await expect(x.tool("approval_carry_status", { repo: url, number: 8 })).rejects.toThrow(/#7/);
  await expect(x.tool("approval_carry_status", { repo: "https://gitlab.com/acme/api/pull/7" })).rejects.toThrow(/for example acme\/api/);
  const proposed = await x.tool("approval_carry_configure", { repo: `https://www.github.com/${REPO}.git`, mode: "observe" });
  expect(proposed).toMatchObject({ changes: [`set ${REPO}`] });
  await expect(x.tool("approval_carry_configure", { repo: "https://example.com/acme/api" })).rejects.toThrow(/for example acme\/api or https:\/\/github\.com\/acme\/api/);
});

test("a judge result not bound to the inputs the run started with is refused", async () => {
  const x = await open();
  expect(await push(x)).toEqual([check(null, H)]);
  const refused = await x.finishJudge({ kind: "rated", rating: "same_intent", reason: "r", model: "m" }, { unbound: true });
  expect(refused).toEqual([check("failure", H, { title: expect.stringContaining("could not rate the change") })]);
});

test("a PR text over the kernel's input cap is cut to fit, keeping every commit and thread", () => {
  const long = (n: number) => "y".repeat(n);
  const file = contextFile({ number: 7, title: "t", body: long(3_000_000), commits: [{ sha: A, message: long(300_000) }], threads: [{ reviewer: "maya", path: "a.ts", body: long(900_000) }] });
  expect(file.length).toBeLessThan(1_900_001);
  const parsed = JSON.parse(file);
  expect(parsed.commits.length).toBe(1);
  expect(parsed.threads[0].reviewer).toBe("maya");
  expect(parsed.body).toContain("[cut:");
  expect(contextFile({ number: 7, title: "t", body: "short", commits: [], threads: [] })).toContain('"short"');
});

test("a PR that returns to an earlier binding posts that verdict again", async () => {
  const x = await open("enforce", A);
  expect(await push(x, A)).toEqual([check("success", A)]);
  await x.pr({ head: A, base_ref: "release" });
  await x.compare({ [`release>${A}`]: { status: "ahead", merge_base: M } });
  expect(await x.github("pull_request.edited", { number: 7, changed: "base", base_ref: "release" })).toEqual([check("failure", A)]);
  await x.pr({ head: A, base_ref: "main" });
  expect(await x.github("pull_request.edited", { number: 7, changed: "base", base_ref: "main" })).toEqual([check("success", A)]);
});

test("a failure while checking a merge group stores no verdict, so the retry still posts the PR's check run", async () => {
  const { x, A8, G, group } = await queue();
  await group([{ number: 7, head: A }, { number: 8, head: A8 }]);
  await x.reviews([{ id: 1, commit: A }, { id: 12, commit: A, reviewer: "lee", state: "CHANGES_REQUESTED" }]);
  await x.db.owner.pool.query("delete from mod_github.answers where k = 'pr:8'");
  const event = () => x.github("pull_request_review.submitted", { number: 7, state: "CHANGES_REQUESTED", head: A }, { author: "lee" });
  await expect(event()).rejects.toThrow();
  const before = (await rows(x, 'select 1 from "mod_approval_carry".verdicts where number = 7')).length;
  await x.pr({ head: A8 }, 8);
  expect(await event()).toEqual([check("failure", A), check("failure", G)]);
  expect((await rows(x, 'select 1 from "mod_approval_carry".verdicts where number = 7')).length).toBe(before + 1);
});

test("a repo with more open PRs than one pass judges is recorded fast, judged over several due passes, and a replay does nothing", async () => {
  const x = await open("observe", A);
  const nums = Array.from({ length: 30 }, (_, i) => 100 + i);
  for (const n of nums) {
    await x.pr({ head: A }, n);
    await x.reviews([{ id: n, commit: A }], n);
  }
  // The App appears after the repo was enabled: the hourly look finds it, and the handler reads only the list of open PRs.
  await x.openPrs("app_required");
  expect(await x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] })).toEqual([]);
  expect(await rows(x, `select repo from "mod_approval_carry".needs_app`)).toEqual([{ repo: REPO }]);
  await x.openPrs(nums.map((number) => ({ number, head: A })));
  await x.db.owner.pool.query(`update "mod_approval_carry".needs_app set retry_at = now() - interval '1 minute'`);
  const handled = await x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] }, "first");
  // Only the record is made: no judging, no check posted, needs_app already clear, every PR due.
  expect(handled).toEqual([expect.objectContaining(due)]);
  expect(x.posts()).toEqual([]);
  expect(await rows(x, `select count(*)::int as n from "mod_approval_carry".needs_app`)).toEqual([{ n: 0 }]);
  expect(await rows(x, `select count(*)::int as n from "mod_approval_carry".due`)).toEqual([{ n: 30 }]);
  // Replaying the event returns the same effects and records nothing more.
  expect(await x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] }, "first")).toEqual(handled);
  // Each due pass judges one PR and asks for the next, until every PR holds a verdict.
  let passes = 0;
  for (let more = true; more; passes++) {
    const out = await drain(x);
    more = out.some((e) => e.kind === "emit");
    expect(out.filter((e) => e.kind === "call")).toHaveLength(1);
  }
  expect(passes).toBe(30);
  expect(await rows(x, `select count(distinct number)::int as n from "mod_approval_carry".verdicts`)).toEqual([{ n: 30 }]);
  expect(await dueRows(x)).toEqual([]);
  expect(await drain(x)).toEqual([]);
});

test("a kept dismissal waits while the PR's verdict is still pending, and is not lost", async () => {
  const x = await open("enforce", H);
  await push(x);
  expect((await x.runs()).length).toBe(1);
  await x.db.owner.pool.query(`insert into "mod_approval_carry".pending_dismissals (repo, number, head, review_ids) values ($1, 7, $2, '{1}')`, [REPO, H]);
  expect(await drain(x)).toEqual([]);
  expect(await rows(x, `select number, retry_at > now() as later from "mod_approval_carry".pending_dismissals`)).toEqual([{ number: 7, later: true }]);
});
