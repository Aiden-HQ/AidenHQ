import { expect, setDefaultTimeout, test } from "bun:test";
import { moduleRetention } from "../../../src/modhost/index.ts";
import { contextFile } from "../src/judge.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { approvalCarryWorld, REPO, sha, type ApprovalCarryWorld } from "./world.ts";
import { A, H, H2, M, B1, HOUR, CONTEXT, OBSERVE, MODEL, MINUTE, setRepo, enable, isDue, settled, openOn, tick, finish, ev, push, drain, due, rated, check, snapshot, events, queue } from "./approval-carry-kit.ts";

// Journeys of the module as the kernel drives it: a feed event goes in, a check run comes out. What a test reads is what the module
// returns (its check runs, the judge runs the kernel holds, its tools); the module's own tables are named only in world.ts.
setDefaultTimeout(60_000);

// One world for the file, emptied before each journey (PR 7 throughout).
const fresh = sharedWorld(approvalCarryWorld, (w) => w.reset());

let h: ApprovalCarryWorld;

const open = async (mode: "observe" | "enforce" = "enforce", head = H) => openOn((h = await fresh()), mode, head);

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

test("a merge group passes on its commit only when every member holds a current pass at its queued head, and is neutral in observe", async () => {
  const { x, A8, group } = await queue(open);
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
  const { x, A8, group } = await queue(open);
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
  const { x, A8, group } = await queue(open);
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
  expect(await x.tool("approval_carry_configure", { edits: [{ repo: REPO, mode: "observe" }] })).toEqual({ changes: [`set ${REPO}`], _aidenhq: { settings_change: [{ kind: "setting", key: "approval_carry", value: { repos: { [REPO]: { enabled: true, mode: "observe", model: MODEL } } }, base: expect.any(Number) }] } });
});

test("one configure call edits several repositories together against the saved setting", async () => {
  const x = await open("enforce", A);
  const out: any = await x.tool("approval_carry_configure", { edits: [{ repo: REPO, mode: "observe" }, { repo: "Acme/Web", model: "m2" }] });
  expect(out.changes).toEqual([`set ${REPO}`, "set acme/web"]);
  expect(out._aidenhq.settings_change).toHaveLength(1);
  expect(out._aidenhq.settings_change[0].value.repos).toEqual({ [REPO]: { enabled: true, mode: "observe", model: MODEL }, "acme/web": { enabled: true, mode: "observe", model: "m2" } });
});

test("the tools take a repository or a pull request as the full address people paste", async () => {
  const x = await open("enforce", A);
  await push(x, A);
  const url = `https://github.com/${REPO}/pull/7/`;
  expect(await x.tool("approval_carry_status", { repo: url })).toEqual(await x.tool("approval_carry_status", { repo: REPO, number: 7 }));
  await expect(x.tool("approval_carry_status", { repo: url, number: 8 })).rejects.toThrow(/#7/);
  await expect(x.tool("approval_carry_status", { repo: "https://gitlab.com/acme/api/pull/7" })).rejects.toThrow(/for example acme\/api/);
  expect(await x.tool("approval_carry_configure", { edits: [{ repo: `https://www.github.com/${REPO}.git`, mode: "observe" }] })).toMatchObject({ changes: [`set ${REPO}`] });
  await expect(x.tool("approval_carry_configure", { edits: [{ repo: "https://example.com/acme/api" }] })).rejects.toThrow(/for example acme\/api or https:\/\/github\.com\/acme\/api/);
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
