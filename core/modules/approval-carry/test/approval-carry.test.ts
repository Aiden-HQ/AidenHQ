import { expect, setDefaultTimeout, test } from "bun:test";
import { moduleRetention } from "../../../src/modhost/index.ts";
import { contextFile } from "../src/judge.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { approvalCarryWorld, REPO, sha, type ApprovalCarryWorld } from "./world.ts";

// Journeys of the module as the kernel drives it: a feed event goes in, a check run comes out. What a test reads is what the module
// returns (its check runs, the judge runs the kernel holds, its tools); the module's own tables are named only in world.ts.
setDefaultTimeout(60_000);
// One world for the file, emptied before each journey (PR 7 throughout).
const fresh = sharedWorld(approvalCarryWorld, (w) => w.reset());
let h: ApprovalCarryWorld;

const A = sha("a"), H = sha("b"), H2 = sha("c"), M = sha("1"), B1 = sha("2");
const CONTEXT = "aidenhq/approval-holds";
const OBSERVE = "aidenhq/approval-holds (observe)";
const MODEL = "~test/judge";
/** A call deadline 2.5 s past the work pass's 15 s reserve (room.ts): the smallest pass that still has room to start a read under load. */
const SHORT_PASS = 17_500;
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const setRepo = (x: ApprovalCarryWorld, mode: "observe" | "enforce") => x.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode, model: MODEL } } });
const enable = (x: ApprovalCarryWorld) => x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] });

type Out = { kind: string; args?: Record<string, unknown> };
const isDue = (e: { kind: string }) => e.kind === "emit";
/** The event handlers only record and owe the due pass: this runs it until it owes no more and returns the module's writes. */
async function settled(x: ApprovalCarryWorld, handled: Promise<Out[]>) {
  const out: Out[] = [];
  let owed = (await handled).some(isDue);
  for (let i = 0; owed && i < 40; i++) {
    const r = await x.deliver("on_due", "approval_carry.due", {});
    out.push(...r.filter((e) => !isDue(e)));
    owed = r.some(isDue);
  }
  return out;
}

/** The PR (number 7) with one approval at A. A push to `head` after it is an ordinary one: A is an ancestor, the base never moved past B1. */
async function open(mode: "observe" | "enforce" = "enforce", head = H) {
  h = await fresh();
  await h.openPrs([]);
  await setRepo(h, mode);
  await h.baseAt("main");
  await h.reviews([{ id: 1, commit: A }]);
  await h.compare({ [`main>${A}`]: { status: "ahead", merge_base: M }, [`${A}>${head}`]: { status: head === A ? "identical" : "ahead", merge_base: A }, [`main>${head}`]: { status: "ahead", merge_base: B1 } });
  await h.pr({ head });
  // The settings are processed first (a journey of its own starts from a repo not yet seen): the repo lists no open PR yet.
  expect(await settled(h, enable(h))).toEqual([]);
  await h.openPrs([{ number: 7, head }]);
  return h;
}
/** The minute clock: a repo waiting for the checker App is listed again once its hour has passed, and what that lists is judged. */
const tick = async (x: ApprovalCarryWorld) => {
  const first = await x.deliver("on_due", "approval-carry.tick", {});
  return [...first.filter((e) => !isDue(e)), ...(await settled(x, Promise.resolve(first)))];
};
const finish = (x: ApprovalCarryWorld, ...a: Parameters<ApprovalCarryWorld["finishJudge"]>) => settled(x, x.finishJudge(...a));
const ev = (x: ApprovalCarryWorld, ...a: Parameters<ApprovalCarryWorld["github"]>) => settled(x, x.github(...a));
const push = (x: ApprovalCarryWorld, head = H) => ev(x, "pull_request.synchronize", { number: 7, head, base_ref: "main" });
const drain = (x: ApprovalCarryWorld) => x.deliver("on_due", "approval_carry.due", {});
const due = { kind: "emit", event: "approval_carry.due", body: {} };
const rated = (rating = "same_intent") => ({ kind: "rated", rating, reason: "r", model: "m" });
const check = (conclusion: string | null, sha: string, extra: Record<string, unknown> = {}) => expect.objectContaining({ kind: "call", connection: "github_checker", tool: "checker_check_run", args: expect.objectContaining({ repo: REPO, sha, conclusion, ...extra }) });
const verdictOf = async (x: ApprovalCarryWorld, number = 7) => ((await x.tool("approval_carry_overview", {})) as { repos: { prs: { number: number; verdict: Record<string, unknown> }[] }[] }).repos[0]?.prs.find((p) => p.number === number)?.verdict;
/** The feed's snapshot of the repo: PR 7 at `head` (reviews digest `reviews`), read at `at`. */
const snapshot = (x: ApprovalCarryWorld, head: string, o: { reviews?: string; prs?: number[] } = {}) =>
  x.github("github.pr_state", { v: 1, reason: "heartbeat", fingerprint: "f", at: new Date().toISOString(), default_branch: "main", default_tip: B1, prs: (o.prs ?? [7]).map((number) => ({ number, head, base_ref: "main", draft: false, fork: false, author: "dev", author_kind: "owner", labels: [], reviews: o.reviews ?? "r1", checks: { state: "none", failed: [] }, statuses: {} })) });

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
  expect((await x.runs()).map((r) => r.spec)).toEqual([{ approved: A, base_merged: B1, approved_base: M, model: MODEL, context: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
  // The same event again starts nothing twice.
  expect(await push(x)).toEqual([]);
  expect((await x.runs()).length).toBe(1);
  const done = await finish(x, { ...rated(), reason: "renumbered the migration", model: "fake-judge" });
  expect(done).toEqual([check("success", H, { name: CONTEXT, summary: expect.stringContaining("maya") })]);
  const summary = String(done[0]?.args?.summary);
  for (const word of [A.slice(0, 12), "same_intent", "renumbered the migration", "fake-judge", H.slice(0, 12), B1.slice(0, 12), MODEL]) expect(summary).toContain(word);
});

test("a change that is different fails with what needs a person, and nobody is asked on the module's own", async () => {
  const x = await open();
  await push(x);
  const done = await finish(x, { kind: "rated", rating: "different", reason: "new endpoint", change: "adds POST /export", model: "m" });
  expect(done).toEqual([check("failure", H, { title: "a change since maya's approval needs a person: adds POST /export" })]);
  expect(await verdictOf(x)).toMatchObject({ reason: "substantive", uncovered: [1] });
  expect(x.posts().filter((e) => e.tool === "checker_request_reviewers" || e.tool === "checker_dismiss_review")).toEqual([]);
});

test("a judge result not bound to the inputs the run started with, or whose judge failed, is an outage and never passes", async () => {
  const x = await open();
  expect(await push(x)).toEqual([check(null, H)]);
  const outage = check("failure", H, { title: expect.stringContaining("could not rate the change") });
  expect(await finish(x, rated(), { unbound: true })).toEqual([outage]);
  await x.elapse(20 * MINUTE);
  expect(await drain(x)).toEqual([check(null, H)]);
  expect(await finish(x, { kind: "error", why: "the model timed out" })).toEqual([outage]);
  // The run ended: a second result for it finds no run to end.
  await expect(finish(x, rated())).rejects.toThrow("no judge run is running");
});

test("a judge result that arrives after the head moved passes neither head", async () => {
  const x = await open();
  await push(x);
  await x.compare({ [`${A}>${H2}`]: { status: "ahead", merge_base: A }, [`main>${H2}`]: { status: "ahead", merge_base: B1 } });
  await x.pr({ head: H2 });
  const done = await finish(x, rated());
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
  expect(await ev(x, "pull_request.edited", { number: 7, changed: "base", base_ref: "release", base_ref_before: "main" })).toEqual([check("failure", A, { title: expect.stringContaining("retargeted") })]);
  // First seen after the retarget: the baseline holds the base at the review's time (from the timeline), so it still fails.
  const y = await open("enforce", A);
  await y.pr({ head: A, base_ref: "release" });
  await y.compare({ [`release>${A}`]: { status: "ahead", merge_base: M } });
  expect(await push(y, A)).toEqual([check("failure", A, { title: expect.stringContaining("retargeted") })]);
  expect(await y.runs()).toEqual([]);
});

test("a PR that returns to an earlier binding posts that verdict again", async () => {
  const x = await open("enforce", A);
  expect(await push(x, A)).toEqual([check("success", A)]);
  await x.pr({ head: A, base_ref: "release" });
  await x.compare({ [`release>${A}`]: { status: "ahead", merge_base: M } });
  expect(await ev(x, "pull_request.edited", { number: 7, changed: "base", base_ref: "release" })).toEqual([check("failure", A)]);
  await x.pr({ head: A, base_ref: "main" });
  expect(await ev(x, "pull_request.edited", { number: 7, changed: "base", base_ref: "main" })).toEqual([check("success", A)]);
});

test("a force-push fails without a judge run, and the base moving under an unchanged head starts none", async () => {
  const x = await open();
  await x.compare({ [`${A}>${H}`]: { status: "diverged", merge_base: M } });
  expect(await push(x)).toEqual([check("failure", H, { title: expect.stringContaining("force-pushed") })]);
  expect(await x.runs()).toEqual([]);
  const y = await open();
  await push(y);
  await finish(y, rated());
  // The live base tip moved; the head still contains B1, so the binding and the rating are the same.
  await y.compare({ [`main>${A}`]: { status: "ahead", merge_base: M } });
  expect(await ev(y, "pull_request.edited", { number: 7, changed: "base", base_ref: "main", base_ref_before: "main" })).toEqual([]);
  expect((await y.runs()).length).toBe(1);
});

test("each approval keeps its own baseline, and the check passes only when every one is covered", async () => {
  const x = await open();
  const A2 = sha("d"), M2 = sha("3");
  await x.reviews([{ id: 1, commit: A }, { id: 2, reviewer: "raj", commit: A2 }]);
  await x.compare({ [`main>${A2}`]: { status: "ahead", merge_base: M2 }, [`${A2}>${H}`]: { status: "ahead", merge_base: A2 } });
  await push(x);
  expect((await x.runs()).map((r) => [r.spec.approved, r.spec.approved_base]).sort()).toEqual([[A, M], [A2, M2]].sort());
  expect(await finish(x, rated())).toEqual([check(null, H)]);
  expect(await finish(x, rated("trivial"))).toEqual([check("success", H)]);
});

test("observe mode posts a neutral check under its own context and changes nothing", async () => {
  const x = await open("observe");
  expect(await push(x)).toEqual([check(null, H, { name: OBSERVE })]);
  const done = await finish(x, { kind: "rated", rating: "different", reason: "new endpoint", change: "adds POST /export", model: "judge-m" });
  expect(done).toEqual([check("neutral", H, { name: OBSERVE, summary: expect.stringContaining("Enforce would have said: failure") })]);
  expect(x.posts().filter((e) => e.args?.name === CONTEXT)).toEqual([]);
  expect(x.posts().filter((e) => e.tool !== "checker_check_run")).toEqual([]);
});

test("a replayed event returns the same effects", async () => {
  const x = await open();
  const first = await x.github("pull_request.synchronize", { number: 7, head: H, base_ref: "main" }, { position: "5000" });
  expect(first).toEqual([expect.objectContaining(due)]);
  expect(await x.github("pull_request.synchronize", { number: 7, head: H, base_ref: "main" }, { position: "5000" })).toEqual(first);
});

test("enabling a repo, or switching it to enforce, judges its open PRs at once", async () => {
  h = await fresh();
  await h.baseAt("main");
  await h.reviews([{ id: 1, commit: A }]);
  await h.pr({ head: A });
  await h.compare({ [`main>${A}`]: { status: "ahead", merge_base: M } });
  await h.openPrs([{ number: 7, head: A }]);
  await setRepo(h, "observe");
  expect(await settled(h, enable(h))).toEqual([check("neutral", A, { name: OBSERVE })]);
  // Saving settings again lists the open PRs again, reads only: the verdict is unchanged, so nothing is posted.
  expect(await settled(h, enable(h))).toEqual([]);
  await setRepo(h, "enforce");
  expect(await settled(h, enable(h))).toEqual([check("success", A, { name: CONTEXT })]);
  // A settings change whose delivery was skipped is caught up by the next feed event.
  await setRepo(h, "observe");
  expect(await settled(h, snapshot(h, A))).toEqual([check("neutral", A, { name: OBSERVE })]);
});

test("a slow GitHub read keeps the pass inside its deadline and defers the item, a minute for a cut and not as a failure", async () => {
  const x = await open();
  await x.github("pull_request.synchronize", { number: 7, head: H, base_ref: "main" });
  // The pass's room for a read is its deadline less the 15 s reserve: a 2.5 s room, and a read that takes longer.
  await x.slow(3_000);
  const started = Date.now();
  const cut = { kind: "approval_carry.due", position: "900001" };
  // Nothing else is due, so the continuation is empty: the minute tick works the deferred item again.
  expect(await x.duePass([cut], SHORT_PASS)).toEqual([]);
  expect(Date.now() - started).toBeLessThan(SHORT_PASS);
  expect(await x.runs()).toEqual([]);
  // The same event delivered again returns the stored effects and reads nothing.
  expect(await x.duePass([cut], SHORT_PASS)).toEqual([]);
  expect(await x.reads("checker_pr")).toBe(1);
  // Not slow any more, the item still waits its minute; then the judge starts normally.
  await x.slow(0);
  expect(await drain(x)).toEqual([]);
  await x.elapse(MINUTE);
  expect(await drain(x)).toEqual([check(null, H)]);
  expect((await x.runs()).length).toBe(1);
}, 40_000);

test("a multi-event batch under a short deadline defers the events after its first item, and the deferred one does not starve the queue", async () => {
  const x = await open();
  await x.pr({ head: H2 }, 8);
  await x.reviews([{ id: 2, commit: A }], 8);
  await x.compare({ [`${A}>${H2}`]: { status: "ahead", merge_base: A }, [`main>${H2}`]: { status: "ahead", merge_base: B1 } });
  await x.github("pull_request.synchronize", { number: 7, head: H, base_ref: "main" });
  await x.github("pull_request.synchronize", { number: 8, head: H2, base_ref: "main" });
  await x.slow(3_000);
  const started = Date.now();
  const batch = [{ kind: "approval_carry.due", position: "900011" }, { kind: "approval_carry.due", position: "900012" }];
  const out = await x.duePass(batch, SHORT_PASS);
  expect(Date.now() - started).toBeLessThan(SHORT_PASS);
  // Only the first event started an item; both events owe a continuation, and replaying them returns the same.
  expect(out).toEqual([expect.objectContaining(due), expect.objectContaining(due)]);
  expect(await x.reads("checker_pr")).toBe(1);
  expect(await x.duePass(batch, SHORT_PASS)).toEqual(out);
  expect(await x.runs()).toEqual([]);
  // The continuation takes the other PR, not the cut one again.
  await x.slow(0);
  expect(await x.duePass([{ kind: "approval_carry.due", position: "900013" }], 30_000)).toEqual([check(null, H2)]);
  expect(await x.reads("checker_pr")).toBe(2);
  expect((await x.runs()).map((r) => r.spec.approved)).toEqual([A]);
}, 40_000);

test("a verify read has its tool call's whole time, not the work pass's reserve", async () => {
  const x = await open();
  await x.slow(2_000);
  const started = Date.now();
  // A deadline 1 s past the reserve: a work pass would have 1 s for the read, a tool has the whole call.
  const out = (await x.tool("approval_carry_verify", { repo: REPO, number: 7, head: H }, 16_000)) as { pass: boolean; why: string };
  // The read ran past the room a work pass would have had in this call (its deadline less the 15 s reserve, 1 s) and still answered: a tool is not held to that reserve.
  expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
  expect(out).toEqual({ pass: false, why: expect.stringContaining("judged again") });
}, 40_000);

test("a judge outage is judged again on a later snapshot once due, waiting longer each time, with no attempt cap", async () => {
  const x = await open();
  await push(x);
  // The failure is shown at once; the PR waits (5 minutes doubling), so a snapshot owes nothing yet.
  expect(await finish(x, { kind: "error", why: "the model timed out" })).toEqual([check("failure", H, { title: expect.stringContaining("could not rate the change") })]);
  expect(await snapshot(x, H)).toEqual([]);
  // Once due, the snapshot owes a pass (no GitHub read in the handler) and the pass starts the second attempt.
  await x.elapse(20 * MINUTE);
  expect(await snapshot(x, H)).toEqual([expect.objectContaining(due)]);
  expect(await drain(x)).toEqual([check(null, H)]);
  expect((await x.runs()).map((r) => r.state)).toEqual(["exited", expect.not.stringMatching(/^exited$/)]);
  // The second wait is longer than the first: the time that was enough before is not enough now.
  await finish(x, { kind: "error", why: "the model timed out again" });
  await x.elapse(20 * MINUTE);
  expect(await drain(x)).toEqual([]);
  await x.elapse(HOUR);
  expect(await drain(x)).toEqual([check(null, H)]);
  expect(await finish(x, rated())).toEqual([check("success", H)]);
  // Judged: nothing is due, and an unchanged snapshot owes nothing.
  await x.elapse(24 * HOUR);
  expect(await drain(x)).toEqual([]);
  expect(await snapshot(x, H)).toEqual([]);
});

test("a push, retarget or review whose event was missed is judged on the next snapshot", async () => {
  const x = await open();
  await push(x);
  await finish(x, rated());
  // The push recorded no reviews digest, so the first snapshot judges once more from live facts and keeps what it saw.
  expect(await snapshot(x, H)).toEqual([expect.objectContaining(due)]);
  await drain(x);
  expect(await snapshot(x, H)).toEqual([]);
  // The PR moved to H2 and no synchronize reached the module.
  await x.compare({ [`${A}>${H2}`]: { status: "ahead", merge_base: A }, [`main>${H2}`]: { status: "ahead", merge_base: B1 } });
  await x.pr({ head: H2 });
  expect(await snapshot(x, H2)).toEqual([expect.objectContaining(due)]);
  expect(await drain(x)).toEqual([check(null, H2)]);
  // A review changed at the same head (a dismissal) is drift too; a closed PR owes nothing.
  await finish(x, rated());
  expect(await snapshot(x, H2, { reviews: "r2" })).toEqual([expect.objectContaining(due)]);
  expect(await snapshot(x, H2, { prs: [] })).toEqual([]);
  expect(await drain(x)).toEqual([]);
});

test("a judge result whose finish event was missed is shown first on the next snapshot, then the clock runs again", async () => {
  const x = await open();
  await push(x);
  await finish(x, { kind: "error", why: "the model timed out" }, { missed: true });
  expect(await snapshot(x, H)).toEqual([expect.objectContaining(due)]);
  // The recovered outage is posted without starting another run.
  expect(await drain(x)).toEqual([check("failure", H, { summary: expect.stringContaining("the model timed out") })]);
  expect((await x.runs()).length).toBe(1);
  // Once its wait ends, the next pass starts the second attempt.
  await x.elapse(20 * MINUTE);
  await drain(x);
  expect((await x.runs()).map((r) => r.state === "exited")).toEqual([true, false]);
});

test("a database error judging one PR undoes only its own work: it backs off and the due pass judges the next", async () => {
  const x = await open("enforce", A);
  await x.pr({ head: A }, 8);
  await x.reviews([{ id: 2, commit: A }], 8);
  await x.openPrs([{ number: 7, head: A }, { number: 8, head: A }]);
  // Storing PR 7's verdict fails in the database (as a statement timeout or a deadlock would).
  const lift = await x.failStoring(7);
  try {
    expect(await snapshot(x, A, { prs: [7, 8] })).toEqual([expect.objectContaining(due)]);
    // PR 7 first: its judging rolls back, its backoff is still written, and the pass asks for the next.
    expect(await drain(x)).toEqual([expect.objectContaining(due)]);
    // The next pass judges PR 8; PR 7 waits.
    expect(await drain(x)).toEqual([check("success", A)]);
    expect(await drain(x)).toEqual([]);
  } finally {
    // The world is shared by the file: the constraint goes with this test.
    await lift();
  }
  await x.elapse(20 * MINUTE);
  expect(await drain(x)).toEqual([check("success", A)]);
});

test("opening the board page judges nothing again", async () => {
  const x = await open();
  await push(x);
  await finish(x, { kind: "error", why: "the model timed out" });
  const before = (await x.runs()).length;
  await x.tool("approval_carry_overview", {});
  await x.deliver("on_core", "settings.changed", { revision: "r", keys: [] });
  expect((await x.runs()).length).toBe(before);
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
  const asked = { resource: REPO, data: { repo: REPO, number: 7 } };
  expect(await events(x, "approval_carry.reevaluate_requested")).toEqual([asked]);
  expect(await settled(x, x.deliver("on_own", "approval_carry.reevaluate_requested", asked))).toEqual([check("failure", A, { title: expect.stringContaining("retargeted") })]);
  // Observe never gates.
  await setRepo(x, "observe");
  expect(await x.tool("approval_carry_verify", { repo: REPO, number: 7, head: A })).toEqual({ pass: true, why: "observe" });
});

/** PR 8 beside PR 7, each at its approved head: 7 passes, 8 holds whatever `reviews` says. */
async function queue() {
  const x = await open("enforce", A);
  const A8 = sha("e");
  await x.pr({ head: A8 }, 8);
  await x.reviews([{ id: 11, commit: A8 }], 8);
  await x.compare({ [`main>${A8}`]: { status: "ahead", merge_base: M } });
  await push(x, A);
  await ev(x, "pull_request.synchronize", { number: 8, head: A8, base_ref: "main" });
  return { x, A8, group: (prs: { number: number; head: string }[], G: string) => ev(x, "merge_group.checks_requested", { head: G, base_ref: "main", prs }) };
}

test("a merge group passes on its commit only when every member holds a current pass at its queued head, and is neutral in observe", async () => {
  const { x, A8, group } = await queue();
  const [G, G2, G3, G4] = [sha("f"), sha("0"), sha("9"), sha("8")];
  expect(await group([{ number: 7, head: A }, { number: 8, head: A8 }], G)).toEqual([check("success", G, { name: CONTEXT })]);
  // A member queued at a head other than the one its pass was for fails the group.
  expect(await group([{ number: 7, head: A }, { number: 8, head: sha("9") }], G2)).toEqual([check("failure", G2, { title: expect.stringContaining("#8") })]);
  // A member with no approval fails it too.
  await x.reviews([], 8);
  await ev(x, "pull_request_review.dismissed", { number: 8, review_id: 11, reviewer: "maya", head: A8 });
  expect((await group([{ number: 7, head: A }, { number: 8, head: A8 }], G3))[0]).toEqual(check("failure", G3));
  await x.reviews([{ id: 11, commit: A8 }], 8);
  await setRepo(x, "observe");
  // The setting changed under every verdict, so the PRs are judged again too: the group's own check is the one to find.
  const observed = await group([{ number: 7, head: A }, { number: 8, head: A8 }], G4);
  const onG4 = observed.filter((e) => e.args?.sha === G4);
  expect(onG4.at(-1)).toEqual(check("neutral", G4, { name: OBSERVE }));
  expect(onG4.filter((e) => e.args?.name === CONTEXT)).toEqual([]);
});

test("an active group is checked again when a member's verdict changes, and a closed group is not", async () => {
  const { x, A8, group } = await queue();
  const G = sha("f"), H8 = sha("7");
  // Member 8 moves to a pushed head that needs the judge: the group waits, then follows the verdict, with no new feed event.
  await x.pr({ head: H8 }, 8);
  await x.compare({ [`${A8}>${H8}`]: { status: "ahead", merge_base: A8 }, [`main>${H8}`]: { status: "ahead", merge_base: B1 } });
  await ev(x, "pull_request.synchronize", { number: 8, head: H8, base_ref: "main" });
  expect(await group([{ number: 7, head: A }, { number: 8, head: H8 }], G)).toEqual([check(null, G, { name: CONTEXT })]);
  expect(await finish(x, rated())).toEqual([check("success", H8), check("success", G, { name: CONTEXT })]);
  // A pass turning into a failure turns the group's check to failure.
  await x.reviews([{ id: 11, commit: A8, state: "CHANGES_REQUESTED" }], 8);
  expect(await ev(x, "pull_request_review.submitted", { number: 8, state: "CHANGES_REQUESTED", head: H8 }, { author: "maya" })).toEqual([check("failure", H8), check("failure", G)]);
  // The queue rebuilt the group: the old commit is closed, and a later change posts nothing on it.
  await ev(x, "merge_group.closed", { head: G });
  await x.reviews([{ id: 11, commit: A8, state: "APPROVED" }], 8);
  expect((await ev(x, "pull_request_review.submitted", { number: 8, state: "APPROVED", head: H8 }, { author: "maya" })).filter((e) => e.args?.sha === G)).toEqual([]);
});

test("a failure while checking a merge group stores no verdict, so the retry still posts the PR's check run", async () => {
  const { x, A8, group } = await queue();
  const G = sha("f");
  await group([{ number: 7, head: A }, { number: 8, head: A8 }], G);
  await x.reviews([{ id: 1, commit: A }, { id: 12, commit: A, reviewer: "lee", state: "CHANGES_REQUESTED" }]);
  await x.db.owner.pool.query("delete from mod_github.answers where k = 'pr:8'");
  // The due pass fails reading member 8 and rolls PR 7's work back: nothing is posted, the PR waits.
  expect(await ev(x, "pull_request_review.submitted", { number: 7, state: "CHANGES_REQUESTED", head: A }, { author: "lee" })).toEqual([]);
  await x.pr({ head: A8 }, 8);
  await x.elapse(20 * MINUTE);
  expect(await settled(x, Promise.resolve([due]))).toEqual([check("failure", A), check("failure", G)]);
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
  expect(await settled(x, x.deliver("on_own", "approval_carry.dismiss_requested", asked))).toEqual([
    expect.objectContaining({ tool: "checker_dismiss_review", args: expect.objectContaining({ repo: REPO, number: 7, review_id: 1, head: H }) }),
    expect.objectContaining({ tool: "checker_request_reviewers", args: { repo: REPO, number: 7, reviewers: ["maya"] } }),
  ]);
  await setRepo(x, "observe");
  await expect(x.tool("approval_carry_dismiss", { repo: REPO, number: 7, head: H })).rejects.toThrow(/observe/);
});

test("a dismissal waits while the PR's verdict is still pending, and is not lost", async () => {
  const x = await open("enforce", H);
  await push(x);
  expect((await x.runs()).length).toBe(1);
  const asked = { resource: REPO, data: { repo: REPO, number: 7, head: H, review_ids: [1] } };
  await x.deliver("on_own", "approval_carry.dismiss_requested", asked);
  expect(await drain(x)).toEqual([]);
  // The judge ends against the PR: the dismissal is applied on its next try.
  await finish(x, { kind: "rated", rating: "different", reason: "r", change: "adds POST /export", model: "m" });
  await x.elapse(5 * MINUTE);
  expect(await settled(x, Promise.resolve([due]))).toEqual([
    expect.objectContaining({ tool: "checker_dismiss_review", args: expect.objectContaining({ review_id: 1, head: H }) }),
    expect.objectContaining({ tool: "checker_request_reviewers", args: { repo: REPO, number: 7, reviewers: ["maya"] } }),
  ]);
});

test("a repo the checker App is not installed on is recorded once, not retried on every event, and resumes when the App is installed", async () => {
  const x = await open("observe", A);
  await x.openPrs("app_required");
  await x.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode: "observe", model: "~test/other" } } });
  // The handler records a listing; the due pass finds the App missing and records that once.
  expect(await settled(x, enable(x))).toEqual([]);
  const overview = () => x.tool("approval_carry_overview", {});
  expect(await overview()).toMatchObject({ repos: [{ repo: REPO, prs: [], needs_app: true }] });
  // Later events skip the repo: no read, no failure, nothing due.
  const reads = await x.reads("checker_pr");
  expect(await snapshot(x, A)).toEqual([]);
  expect(await push(x)).toEqual([]);
  expect(await drain(x)).toEqual([]);
  expect(await x.reads("checker_pr")).toBe(reads);
  // A merge group is only noted meanwhile (it is never re-sent); it is checked once the App works.
  const G = sha("f");
  expect(await ev(x, "merge_group.checks_requested", { head: G, base_ref: "main", prs: [{ number: 7, head: A }] })).toEqual([]);
  // Still not installed an hour on: recorded again, quietly.
  await x.elapse(HOUR);
  expect(await tick(x)).toEqual([]);
  expect(await overview()).toMatchObject({ repos: [{ needs_app: true }] });
  // Installed: the next look after the hour judges the open PRs and clears the record.
  await x.openPrs([{ number: 7, head: A }]);
  await x.elapse(HOUR);
  const resumed = await tick(x);
  expect(resumed).toContainEqual(check("neutral", A, { name: OBSERVE }));
  expect(resumed).toContainEqual(check("neutral", G, { name: OBSERVE }));
  expect(await overview()).toMatchObject({ repos: [{ needs_app: false }] });
  // The App removed after the repo was judged is recorded on the next PR event or merge group, and never retried.
  await x.openPrs("app_required");
  await x.db.owner.pool.query(`insert into mod_github.answers (k, v) values ('pr:7', '"app_required"') on conflict (k) do update set v = excluded.v`);
  expect(await push(x, H)).toEqual([]);
  expect(await overview()).toMatchObject({ repos: [{ needs_app: true }] });
  const after = await x.reads("checker_pr");
  expect(await push(x, H2)).toEqual([]);
  expect(await ev(x, "merge_group.checks_requested", { head: sha("e"), base_ref: "main", prs: [{ number: 7, head: H2 }] })).toEqual([]);
  expect(await x.reads("checker_pr")).toBe(after);
});

test("dismissals asked for while the checker App is gone are kept together, not retried, and applied once the App is back", async () => {
  const x = await open("enforce", A);
  await x.reviews([{ id: 1, commit: A }, { id: 2, reviewer: "raj", commit: A }]);
  await x.compare({ [`${A}>${H}`]: { status: "diverged", merge_base: M }, [`main>${H}`]: { status: "ahead", merge_base: B1 } });
  await x.pr({ head: H });
  await push(x, H);
  // The App is removed: the asks are recorded (no read in the handler) and the due pass meets the missing App and stops.
  await x.db.owner.pool.query(`insert into mod_github.answers (k, v) values ('pr:7', '"app_required"') on conflict (k) do update set v = excluded.v`);
  for (const id of [1, 2]) {
    const asked = { resource: REPO, data: { repo: REPO, number: 7, head: H, review_ids: [id] } };
    expect(await x.deliver("on_own", "approval_carry.dismiss_requested", asked, `dismiss-${id}`)).toEqual([expect.objectContaining(due)]);
  }
  expect(await drain(x)).toEqual([]);
  expect(await x.tool("approval_carry_overview", {})).toMatchObject({ repos: [{ needs_app: true }] });
  // The App is back: the hourly look applies both kept dismissals and asks their reviewers again, once.
  await x.pr({ head: H });
  await x.openPrs([{ number: 7, head: H }]);
  await x.elapse(HOUR);
  const applied = await tick(x);
  for (const review_id of [1, 2]) expect(applied).toContainEqual(expect.objectContaining({ tool: "checker_dismiss_review", args: expect.objectContaining({ repo: REPO, number: 7, review_id, head: H }) }));
  expect(applied).toContainEqual(expect.objectContaining({ tool: "checker_request_reviewers", args: { repo: REPO, number: 7, reviewers: ["maya", "raj"] } }));
  expect(await x.tool("approval_carry_overview", {})).toMatchObject({ repos: [{ needs_app: false }] });
  await x.elapse(HOUR);
  expect(await tick(x)).toEqual([]);
});

test("the page shows each enabled repo's PRs with their verdicts, and the configure tool only proposes a setting change", async () => {
  const x = await open("enforce", A);
  await push(x, A);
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
  expect(await x.tool("approval_carry_configure", { repo: `https://www.github.com/${REPO}.git`, mode: "observe" })).toMatchObject({ changes: [`set ${REPO}`] });
  await expect(x.tool("approval_carry_configure", { repo: "https://example.com/acme/api" })).rejects.toThrow(/for example acme\/api or https:\/\/github\.com\/acme\/api/);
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

test("retention: a verdict a newer one replaced goes after 30 days, the PR's latest stays, and returning to an earlier binding keeps that verdict", async () => {
  const x = await open("enforce", A);
  await push(x, A);
  await x.compare({ [`release>${A}`]: { status: "ahead", merge_base: M } });
  await x.pr({ head: A, base_ref: "release" });
  await ev(x, "pull_request.edited", { number: 7, changed: "base", base_ref: "release" });
  expect(await x.verdictMarks()).toEqual([{ reason: "ok", replaced: true }, { reason: expect.any(String), replaced: false }]);
  await moduleRetention(x.host, new Date(Date.now() + 40 * 86_400_000));
  expect(await x.verdictMarks()).toEqual([{ reason: expect.any(String), replaced: false }]);
  await x.pr({ head: A, base_ref: "main" });
  await ev(x, "pull_request.edited", { number: 7, changed: "base", base_ref: "main" });
  expect(await x.verdictMarks()).toEqual([{ reason: expect.any(String), replaced: true }, { reason: "ok", replaced: false }]);
});

test("a repo with more open PRs than one pass judges is listed fast, judged over several due passes, and a replay does nothing", async () => {
  const x = await open("observe", A);
  const nums = Array.from({ length: 30 }, (_, i) => 100 + i);
  for (const n of nums) {
    await x.pr({ head: A }, n);
    await x.reviews([{ id: n, commit: A }], n);
  }
  // The App was missing when the repo was enabled; the hourly look finds it and the due pass lists the open PRs.
  await x.openPrs("app_required");
  await x.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode: "observe", model: "~test/other" } } });
  expect(await settled(x, enable(x))).toEqual([]);
  await x.openPrs(nums.map((number) => ({ number, head: A })));
  await x.elapse(HOUR);
  const handled = await x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] }, "first");
  // The handler only records the listing: no read, no judging, nothing posted.
  expect(handled).toEqual([expect.objectContaining(due)]);
  expect(x.posts()).toEqual([]);
  // Replaying the event returns the same effects.
  expect(await x.deliver("on_core", "settings.changed", { revision: "r", keys: ["approval_carry"] }, "first")).toEqual(handled);
  // The first due pass lists the open PRs and judges none; each pass after judges one and asks for the next.
  expect(await drain(x)).toEqual([expect.objectContaining(due)]);
  expect(x.posts()).toEqual([]);
  let passes = 0;
  for (let more = true; more; passes++) {
    const out = await drain(x);
    more = out.some(isDue);
    expect(out.filter((e) => e.kind === "call")).toHaveLength(1);
  }
  expect(passes).toBe(30);
  expect(x.posts().filter((e) => e.args?.conclusion === "neutral")).toHaveLength(30);
  expect(await drain(x)).toEqual([]);
});

test("the event handlers read nothing from GitHub and start no judge: that is the due pass's work", async () => {
  const x = await open();
  await push(x);
  expect((await x.runs()).length).toBe(1);
  // Every read of the stand-in now fails loudly, so a handler that reads would throw.
  await x.db.owner.pool.query("delete from mod_github.answers");
  const onlyDue = (effects: { kind: string }[]) => expect(effects).toEqual([expect.objectContaining(due)]);
  onlyDue(await x.github("pull_request.synchronize", { number: 7, head: H2, base_ref: "main" }));
  onlyDue(await x.github("pull_request_review.submitted", { number: 7, state: "APPROVED", head: H }, { author: "maya" }));
  onlyDue(await x.github("merge_group.checks_requested", { head: sha("f"), base_ref: "main", prs: [{ number: 7, head: H }] }));
  onlyDue(await x.github("github.pr_state", { v: 1, reason: "heartbeat", fingerprint: "f", at: new Date().toISOString(), default_branch: "main", default_tip: B1, prs: [{ number: 7, head: H2, base_ref: "main", draft: false, fork: false, author: "dev", author_kind: "owner", labels: [], reviews: "r9", checks: { state: "none", failed: [] }, statuses: {} }] }));
  await x.setting("approval_carry", { repos: { [REPO]: { enabled: true, mode: "observe", model: MODEL } } });
  onlyDue(await enable(x));
  onlyDue(await x.deliver("on_own", "approval_carry.reevaluate_requested", { resource: REPO, data: { repo: REPO, number: 7 } }));
  onlyDue(await x.deliver("on_own", "approval_carry.dismiss_requested", { resource: REPO, data: { repo: REPO, number: 7, head: H, review_ids: [1] } }));
  onlyDue(await x.finishJudge(rated()));
  expect((await x.runs()).length).toBe(1);
  expect(x.posts().filter((e) => e.tool !== "checker_check_run").length).toBe(0);
});
