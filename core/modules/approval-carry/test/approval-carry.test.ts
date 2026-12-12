import { expect, setDefaultTimeout, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { approvalCarryWorld, REPO, sha, type ApprovalCarryWorld } from "./world.ts";
import { A, H, H2, M, B1, HOUR, CONTEXT, OBSERVE, MODEL, SHORT_PASS, MINUTE, setRepo, enable, settled, openOn, tick, finish, ev, push, drain, due, rated, check, verdictOf, snapshot, events, queue } from "./approval-carry-kit.ts";

// Journeys of the module as the kernel drives it: a feed event goes in, a check run comes out. What a test reads is what the module
// returns (its check runs, the judge runs the kernel holds, its tools); the module's own tables are named only in world.ts.
setDefaultTimeout(60_000);

// One world for the file, emptied before each journey (PR 7 throughout).
const fresh = sharedWorld(approvalCarryWorld, (w) => w.reset());

let h: ApprovalCarryWorld;

const open = async (mode: "observe" | "enforce" = "enforce", head = H) => openOn((h = await fresh()), mode, head);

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
