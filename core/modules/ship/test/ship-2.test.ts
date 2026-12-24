import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest, z } from "@aidenhq/core-sdk";
import { effective } from "../src/settings.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";
import { REPO, event, op, delivered, feed, entry, snapshot, taskEvent, tick, throughRepair, rows, waitRow, dueNow, ship, recovered, calls, tasks, without, merge, pastGrace, said, outcome, dismiss, approval } from "./ship-helpers.ts";

// Ship's journeys, part 2 of 3 (one file runs its journeys one at a time, so the parts run side by side). One world for the file, with the approval-carry stand-in installed (a journey that never touches it is unaffected), reset before each
// journey; journeys use their own PR numbers.
const fresh = sharedWorld<ShipWorld, [bare?: "bare"]>((bare?: "bare") => shipWorld({ carry: !bare }), resetShipWorld, { key: (bare?: "bare") => bare ?? "" });
let h: ShipWorld;

test("a wait on a person's approval is read again when the snapshot shows its reviews changed, not only on its recheck", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "standard" });
  await feed(h, event("pull_request.labeled", { number: 43, label: "ship", actor: "maya" }));
  // A required-review rule can be lifted with no PR change at all: the wait keeps a recheck (30 minutes).
  expect(await rows(h, "select wait_code, d.next_at > now() + interval '29 minutes' as recheck from mod_ship.adoptions join mod_ship.due d using (repo, number) where number = 43")).toEqual([{ wait_code: "approval", recheck: true }]);
  await snapshot(h, [entry(43, "h1")]);
  const n = (await h.asked()).length;
  await snapshot(h, [entry(43, "h1")], { reason: "heartbeat" });
  expect((await h.asked()).length).toBe(n);
  // Someone approved it: its reviews changed, so it is read, and waits on approval no longer.
  await h.facts({ tier: "standard" });
  await snapshot(h, [entry(43, "h1", { reviews: "a1b2c3d4e5f60718" })]);
  expect((await h.asked()).length).toBeGreaterThan(n);
  expect((await waitRow(h, 43))?.wait_code).not.toBe("approval");
});

test("a re-run GitHub refused goes on to the CI fix at once, not after its grace; one it took is waited for", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", checks: { state: "red", failing: 1 } });
  const first = await feed(h, event("pull_request.opened", { number: 26, head: "h1" }, { author: "aidenhq" }));
  expect(first).toContainEqual(expect.objectContaining({ tool: "pr_rerun", ref: `rerun:${REPO}#26@h1` }));
  // Delivered: the re-run runs, and the head's red is judged again only after its grace.
  expect(tasks(await said(h, `rerun:${REPO}#26@h1`, "pr_rerun", "delivered"))).toEqual([]);
  expect(tasks(await feed(h, event("check_run.completed", { head: "h1", prs: [26] })))).toEqual([]);
  // GitHub's 403 (a run it can't retry): the PR is rounded at once and the CI fix is filed, with no second re-run.
  const fallback = await said(h, `rerun:${REPO}#26@h1`, "pr_rerun", "failed", 'the vendor refused the write: 403 {"message":"This workflow run cannot be retried"}');
  expect(calls(fallback, "pr_rerun")).toEqual([]);
  expect(tasks(fallback)).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#26:h1:g1:ci`] })]);
  await taskEvent(h, "task.created", "t26", [`ship:fix:${REPO}#26:h1:g1:ci`]);
  // The red runs changed between the decision and the send, so nothing was sent: the re-run is asked again with the runs as they are.
  // The fix task at work holds the new head until it ends.
  await h.facts({ task: "t1", head: "h2", checks: { state: "red", failing: 1 } });
  expect(calls(await feed(h, event("pull_request.synchronize", { number: 26, head: "h2" })), "pr_rerun")).toEqual([]);
  expect(calls(await taskEvent(h, "task.done", "t26"), "pr_rerun")).toHaveLength(1);
  const retry = await said(h, `rerun:${REPO}#26@h2`, "pr_rerun", "refused", "acme/api#26's red runs or wedged jobs changed since the re-run was decided: nothing was sent");
  expect(calls(retry, "pr_rerun")).toEqual([{ repo: REPO, number: 26, head: "h2" }]);
  expect(tasks(retry)).toEqual([]);
  // A refusal for a head Ship no longer holds asks nothing.
  expect(await said(h, `rerun:${REPO}#26@h0`, "pr_rerun", "refused", "no red Actions run")).toEqual([]);
});

test("green checks the code host still won't merge hold the PR with its reason; a verdict that is only waiting stays quiet", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", review: { passed: false, open_findings: 0 } });
  // Waiting (code review's verdict not in yet): nothing is asked and nothing is held.
  expect(await feed(h, event("pull_request.opened", { number: 27, head: "h1" }, { author: "aidenhq" }))).toEqual([]);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]).toEqual({ state: "active" });
  // A verdict no wait clears (a branch rule Ship has no write for): held where a person and the Fleet Steward see why.
  await h.facts({ task: "t1", mergeFail: "GitHub won't merge it (blocked by a branch rule)" });
  const held = await feed(h, event("check_run.completed", { head: "h1", prs: [27] }));
  expect(calls(held, "pr_merge")).toEqual([]);
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "verdict_fail", wait_why: "the code host won't merge it: GitHub won't merge it (blocked by a branch rule)" });
  // Quiet: the blocker is a person's to clear, and a push from the fix's agent would cancel an approval without clearing it.
  expect(held.filter((e) => e.kind === "comment")).toEqual([]);
  expect(calls(held, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("blocked by a branch rule") })]);
  // The blocker cleared with no new commit (a rule changed): the next event at that head resumes Ship, and it merges.
  await h.facts({ task: "t1" });
  expect(without(await feed(h, event("check_run.completed", { head: "h1", prs: [27] })), "pr_note")).toEqual([merge(27, "h1")]);
});

test("the tick rechecks a held merge verdict with no event: a changed reason reaches the PR, and a cleared rule merges", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", mergeFail: "GitHub won't merge it (blocked by a branch rule)" });
  expect(without(await feed(h, event("pull_request.opened", { number: 28, head: "h1" }, { author: "aidenhq" })), "pr_note")).toEqual([]);
  expect(await waitRow(h, 28)).toMatchObject({ state: "active", wait_code: "verdict_fail", wait_why: "the code host won't merge it: GitHub won't merge it (blocked by a branch rule)" });
  // A branch rule's verdict is not in the feed's snapshot: the wait is read again on its recheck (30 minutes), without any PR event of its own.
  expect(calls(await tick(h), "pr_merge")).toEqual([]);
  expect((await rows(h, "select next_at between now() + interval '29 minutes' and now() + interval '31 minutes' as recheck from mod_ship.due where number = 28"))[0]).toEqual({ recheck: true });
  await dueNow(h, 28);
  expect(calls(await tick(h), "pr_merge")).toEqual([]);
  expect(await waitRow(h, 28)).toMatchObject({ wait_code: "verdict_fail" });
  // The same rule now refuses for a different reason: the round re-decides and the PR says the current blocker.
  await h.facts({ task: "t1", mergeFail: "Required status check is expected" });
  await dueNow(h, 28);
  const changed = await tick(h);
  expect(calls(changed, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("Required status check is expected") })]);
  expect(await waitRow(h, 28)).toMatchObject({ wait_code: "verdict_fail", wait_why: "the code host won't merge it: Required status check is expected" });
  // The blocker cleared with no new commit: the next recheck asks for the merge.
  await h.facts({ task: "t1" });
  await dueNow(h, 28);
  expect(calls(await tick(h), "pr_merge")).toEqual([{ repo: REPO, number: 28, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
});

test("a merge GitHub refused is asked again hourly, said on the PR once per reason, and the fleet hears of it until it merges", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  expect(await feed(h, event("pull_request.opened", { number: 24, head: "h1" }, { author: "aidenhq" }))).toEqual([merge(24, "h1")]);
  // A refusal before sending, or at a head Ship no longer holds, changes nothing: the merge is asked again later.
  expect(await outcome(h, "pr_merge", { repo: REPO, number: 24, head: "h1" }, "refused", "refused (refused): not ready")).toEqual([]);
  expect(await outcome(h, "pr_merge", { repo: REPO, number: 24, head: "h0" }, "failed", "failed: the vendor refused the write: 405 no")).toEqual([]);
  expect(await outcome(h, "pr_merge", { repo: REPO, number: 24, head: "h1" }, "failed", "failed: no longer allowed, so nothing was sent: checks pending")).toEqual([]);
  // GitHub's own no at the asked head: the PR stays Ship's; no comment, enqueue or task reaches an agent (a fleet PR has no status note).
  const why = 'failed: the vendor refused the write: 403 {"message":"refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission"}';
  expect(await outcome(h, "pr_merge", { repo: REPO, number: 24, head: "h1" }, "failed", why)).toEqual([]);
  expect((await rows(h, "select state from mod_ship.adoptions where number = 24"))[0]).toEqual({ state: "active" });
  const health = async () => (await rows(h, "select detail from core.module_health where module = 'ship'"))[0]?.detail;
  expect(await health()).toEqual(expect.stringContaining(`1 PR merge refused by GitHub (asked again, at most hourly); ${REPO}#24: 403`));
  // Within the hour nothing is asked, however often it is rounded; after it, the merge is asked again through the full round.
  expect(calls(await feed(h, event("status", { head: "h1", prs: [24] })), "pr_merge")).toEqual([]);
  expect(calls(await tick(h), "pr_merge")).toEqual([]);
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '61 minutes' where number = 24");
  await rows(h, "update mod_ship.due set next_at = now() where number = 24");
  expect((await tick(h)).filter((e) => e.tool === "pr_merge")).toEqual([merge(24, "h1")]);
  // Refused again for another reason: the fleet hears GitHub's latest words; never held, so no cap is reached.
  for (let i = 0; i < 4; i++) {
    expect(await outcome(h, "pr_merge", { repo: REPO, number: 24, head: "h1" }, "failed", "failed: the vendor refused the write: 405 Required status check is expected")).toEqual([]);
    await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '61 minutes' where number = 24");
  await rows(h, "update mod_ship.due set next_at = now() where number = 24");
    expect(calls(await tick(h), "pr_merge")).toHaveLength(1);
  }
  expect(await health()).toEqual(expect.stringContaining("405 Required status check"));
  // GitHub takes it: it merges, and Ship is healthy again, told with that evidence.
  await h.facts({ task: "t1", state: "merged" });
  await feed(h, event("pull_request.closed", { number: 24, merged: true }));
  expect(await recovered(h)).toBe(true);
});

test("the fleet hears the latest refusal, whichever PR it is on", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  expect(await feed(h, event("pull_request.opened", { number: 24, head: "h1" }, { author: "aidenhq" }))).toEqual([merge(24, "h1")]);
  expect(await feed(h, event("pull_request.opened", { number: 30, head: "h1" }, { author: "aidenhq" }))).toEqual([merge(30, "h1")]);
  const health = async () => (await rows(h, "select detail from core.module_health where module = 'ship'"))[0]?.detail;
  const refuse = (n: number, why: string) => outcome(h, "pr_merge", { repo: REPO, number: n, head: "h1" }, "failed", `failed: the vendor refused the write: ${why}`);
  expect(await refuse(24, "403 older permission")).toEqual([]);
  expect(await health()).toEqual(expect.stringContaining(`${REPO}#24: 403 older permission`));
  expect(await rows(h, "select count(*)::int as n from mod_ship.adoptions where refused_at is not null")).toEqual([{ n: 1 }]);
  // The lower-numbered PR's refusal is older: the higher-numbered PR's is what the fleet hears, at any order of arrival.
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '2 hours' where number = 24");
  expect(await refuse(30, "405 newer rule")).toEqual([]);
  expect(await health()).toEqual(expect.stringContaining(`${REPO}#30: 405 newer rule`));
  // And a new refusal on the first PR becomes the latest again, with its new words.
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '1 hour' where number = 30");
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '3 hours' where number = 24");
  await rows(h, "update mod_ship.due set next_at = now() where number = 24");
  expect((await tick(h)).filter((e) => e.tool === "pr_merge")).toEqual([merge(24, "h1")]);
  expect(await refuse(24, "403 changed permission")).toEqual([]);
  expect(await health()).toEqual(expect.stringContaining(`${REPO}#24: 403 changed permission`));
  expect(await rows(h, "select count(*)::int as n from mod_ship.adoptions where refused_at is not null")).toEqual([{ n: 2 }]);
});

test("a refusal ends when the repo's settings leave the merge to a person", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  expect(await feed(h, event("pull_request.opened", { number: 24, head: "h1" }, { author: "aidenhq" }))).toEqual([merge(24, "h1")]);
  expect(await outcome(h, "pr_merge", { repo: REPO, number: 24, head: "h1" }, "failed", "failed: the vendor refused the write: 403 missing workflows permission")).toEqual([]);
  const health = async () => (await rows(h, "select detail from core.module_health where module = 'ship'"))[0]?.detail;
  expect(await health()).toEqual(expect.stringContaining("403 missing workflows permission"));
  // The owner leaves merges to a person: the retry hour comes, Ship asks nothing, and the refusal and its health row end.
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { preset: "cautious", by_tier: { standard: { merge: "off" } } } } });
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '61 minutes' where number = 24");
  await rows(h, "update mod_ship.due set next_at = now() where number = 24");
  expect(calls(await tick(h), "pr_merge")).toEqual([]);
  expect((await rows(h, "select refused, refused_at from mod_ship.adoptions where number = 24"))[0]).toEqual({ refused: null, refused_at: null });
  expect(await recovered(h)).toBe(true);
});

test("a refusal's note that failed to post is sent again by a later round", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await feed(h, event("pull_request.labeled", { number: 224, label: "ship", actor: "maya" }));
  const first = await outcome(h, "pr_merge", { repo: REPO, number: 224, head: "h1" }, "failed", "failed: the vendor refused the write: 405 Required status check is expected");
  const note = first.find((e) => e.kind === "call" && e.tool === "pr_note");
  expect(note?.ref).toEqual(expect.stringMatching(/^note:/));
  await said(h, String(note?.ref), "pr_note", "failed");
  // Past the note wait, an ordinary round (its checks are pending, so no merge is asked) posts the refusal's line again.
  await h.facts({ checks: { state: "pending", failing: 0 } });
  await rows(h, "update mod_ship.adoptions set saying_at = now() - interval '11 minutes' where number = 224");
  const retry = await feed(h, event("status", { head: "h1", prs: [224] }));
  expect(calls(retry, "pr_merge")).toEqual([]);
  expect(calls(retry, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("GitHub refused Ship's merge of this pull request: 405 Required status check is expected. Ship asks again soon, then less often (at most hourly).") })]);
  // Delivered this time, so another round says nothing.
  expect(calls(await feed(h, event("status", { head: "h1", prs: [224] })), "pr_note")).toEqual([]);
});

test("a member's PR is told GitHub's refusal once, and a new head clears it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await feed(h, event("pull_request.labeled", { number: 224, label: "ship", actor: "maya" }));
  const refuse = () => outcome(h, "pr_merge", { repo: REPO, number: 224, head: "h1" }, "failed", "failed: the vendor refused the write: 405 Required status check is expected");
  expect(calls(await delivered(h, await refuse()), "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("GitHub refused Ship's merge of this pull request: 405 Required status check is expected. Ship asks again soon, then less often (at most hourly).") })]);
  expect(calls(await refuse(), "pr_note")).toEqual([]);
  // The hourly ask says nothing of its own, and the same refusal again is not said twice.
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '61 minutes' where number = 224");
  await rows(h, "update mod_ship.due set next_at = now() where number = 224");
  const retry = await delivered(h, await tick(h));
  expect(calls(retry, "pr_merge")).toHaveLength(1);
  expect(calls(retry, "pr_note")).toEqual([]);
  expect(calls(await refuse(), "pr_note")).toEqual([]);
  await h.facts({ head: "h2" });
  expect(calls(await feed(h, event("pull_request.synchronize", { number: 224, head: "h2" })), "pr_merge")).toHaveLength(1);
  expect((await rows(h, "select refused, refused_at from mod_ship.adoptions where number = 224"))[0]).toEqual({ refused: null, refused_at: null });
});

test("a closed PR's refusal does not come back when it is reopened", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await feed(h, event("pull_request.labeled", { number: 224, label: "ship", actor: "maya" }));
  await outcome(h, "pr_merge", { repo: REPO, number: 224, head: "h1" }, "failed", "failed: the vendor refused the write: 405 Required status check is expected");
  expect((await rows(h, "select refused from mod_ship.adoptions where number = 224"))[0]).toEqual({ refused: "405 Required status check is expected" });
  await feed(h, event("pull_request.closed", { number: 224, merged: false }));
  expect((await rows(h, "select state, refused, refused_at from mod_ship.adoptions where number = 224"))[0]).toEqual({ state: "closed", refused: null, refused_at: null });
  await feed(h, event("pull_request.reopened", { number: 224, head: "h1" }));
  expect((await rows(h, "select state, refused, refused_at from mod_ship.adoptions where number = 224"))[0]).toEqual({ state: "active", refused: null, refused_at: null });
  expect(await recovered(h)).toBe(true);
});

test("every wait Ship makes is bounded: an update that never lands, wedged checks that stay running and a retarget that never takes are asked again with a wait that doubles, and none holds the PR", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", behind: true });
  expect(calls(await feed(h, event("pull_request.opened", { number: 25, head: "h1" }, { author: "aidenhq" })), "pr_update_branch")).toHaveLength(1);
  expect(calls(await feed(h, event("status", { head: "h1", prs: [25] })), "pr_update_branch")).toEqual([]);
  // Its deadline is the update's own wait: due then with no event, and asked again.
  expect((await rows(h, "select next_at between now() + interval '9 minutes' and now() + interval '11 minutes' as due from mod_ship.due"))[0]).toEqual({ due: true });
  await h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '11 minutes' where kind = 'update'");
  await dueNow(h, 25);
  const update = await tick(h);
  expect(calls(update, "pr_update_branch")).toHaveLength(1);
  expect(update.filter((e) => e.kind === "comment")).toEqual([]);
  // A new head; its checks stay running 20 minutes after the stuck jobs were re-run: they are re-run again.
  await h.facts({ task: "t1", head: "h2", checks: { state: "pending", failing: 0 } });
  await feed(h, event("pull_request.synchronize", { number: 25, head: "h2" }));
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '21 minutes'");
  const unwedge = await feed(h, event("status", { head: "h2", prs: [25] }));
  expect(unwedge).toContainEqual(expect.objectContaining({ tool: "pr_rerun", ref: `unwedge:${REPO}#25@h2` }));
  await said(h, `unwedge:${REPO}#25@h2`, "pr_rerun", "delivered");
  await h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '21 minutes' where kind = 'unwedge'");
  const again = await feed(h, event("status", { head: "h2", prs: [25] }));
  expect(again).toContainEqual(expect.objectContaining({ tool: "pr_rerun", ref: `unwedge:${REPO}#25@h2~2` }));
  expect(again.filter((e) => e.kind === "comment")).toEqual([]);
  // A retarget that never takes is asked again: after ten minutes, then twenty, then forty.
  await h.facts({ task: "t1", head: "h3", retarget: true });
  await feed(h, event("pull_request.synchronize", { number: 25, head: "h3" }));
  for (const ago of [11, 21, 41]) {
    await h.db.owner.pool.query(`update mod_ship.asks set at = now() - interval '${ago} minutes' where kind = 'retarget'`);
    expect(calls(await feed(h, event("status", { head: "h3", prs: [25] })), "pr_retarget")).toHaveLength(1);
  }
  await feed(h, event("status", { head: "h3", prs: [25] }));
  expect(await waitRow(h, 25)).toMatchObject({ state: "active", wait_code: "retarget" });
});

test("a missing required check is updated afresh when the base moves, without a new head", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const missing = { checks: { state: "pending" as const, failing: 0 }, missing: ["ci-required"] };
  await h.facts({ task: "t1", baseSha: "b1", ...missing });
  await feed(h, event("pull_request.opened", { number: 90, head: "h1" }, { author: "aidenhq" }));
  await rows(h, "update mod_ship.adoptions set head_at = now() - interval '25 minutes' where number = 90");
  expect(calls(await feed(h, event("status", { head: "h1", prs: [90] })), "pr_update_branch")).toEqual([{ repo: REPO, number: 90, head: "h1" }]);
  // GitHub had no new commits to bring in, so the update did not land and asked nothing else of the head.
  await said(h, `update:${REPO}#90@h1`, "pr_update_branch", "failed", 'the vendor refused the write: 422 {"message":"There are no new commits on the base branch."}');
  await rows(h, "update mod_ship.asks set at = now() - interval '11 minutes' where number = 90 and kind = 'update'");
  expect(calls(await feed(h, event("status", { head: "h1", prs: [90] })), "pr_update_branch")).toEqual([]);
  expect(await waitRow(h, 90)).toMatchObject({ state: "active", wait_code: "required_missing" });
  // The base moved: the same head's update is asked again against the new tip.
  await h.facts({ task: "t1", baseSha: "b2", ...missing });
  expect(calls(await feed(h, event("status", { head: "h1", prs: [90] })), "pr_update_branch")).toEqual([{ repo: REPO, number: 90, head: "h1" }]);
  expect((await rows(h, "select base_sha, tries from mod_ship.asks where number = 90 and kind = 'update'"))[0]).toEqual({ base_sha: "b2", tries: 2 });
});

test("the tick nudges a quiet person's PR in fixed words, closes it bound to its head and quiet spell, and sweeps branches daily", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  // Waiting on its author: a red check.
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.opened", { number: 12 }, { author: "Zed" }));
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '8 days'");
  const first = await tick(h);
  expect(calls(first, "pr_note")).toEqual([{ repo: REPO, number: 12, marker: "aidenhq-ship-quiet", body: "This pull request has been quiet for 8 days. It will be closed in 7 more days unless there is new activity from @zed." }]);
  expect(calls(first, "branch_delete")).toEqual([{ repo: REPO, branch: "agent/1/done", tip: "d".repeat(40), pr: 1 }]);
  // The daily duties ran: a second tick the same day does neither.
  expect(await tick(h)).toEqual([]);
  // Author activity clears the nudge; quiet again after one, the close names its head and the last activity.
  await feed(h, event("pull_request.synchronize", { number: 12 }, { author: "zed" }));
  expect((await rows(h, "select nudged_at from mod_ship.watched"))[0]?.nudged_at).toBeNull();
  // New commits after the reminder start the quiet spell over rather than close it.
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '20 days', nudged_at = now() - interval '8 days', close_by = now() - interval '1 day', nudge_head = 'h0'");
  await h.db.owner.pool.query("update mod_ship.duties set at = now() - interval '1 day'");
  expect(calls(await tick(h), "pr_close")).toEqual([]);
  expect((await rows(h, "select nudged_at, (activity > now() - interval '1 minute') as fresh from mod_ship.watched"))[0]).toEqual({ nudged_at: null, fresh: true });
  // The close is bound to the head the reminder was given at, the quiet spell and the reminder being on the PR in time.
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '20 days', nudged_at = now() - interval '8 days', close_by = now() - interval '1 day', nudge_head = 'h1'");
  await h.db.owner.pool.query("update mod_ship.duties set at = now() - interval '1 day'");
  const closing = await tick(h);
  expect(calls(closing, "pr_close")).toEqual([{ repo: REPO, number: 12, head: "h1", quiet_since: expect.any(String), reminded: { marker: "aidenhq-ship-quiet", by: expect.any(String) } }]);
  // The closing words follow only the close's delivered outcome.
  expect(calls(closing, "pr_note")).toEqual([]);
  // A close that never landed (here: no confirmation by the next day) sends the reminder again.
  await h.db.owner.pool.query("update mod_ship.watched set closing_at = now() - interval '21 hours'");
  await h.db.owner.pool.query("update mod_ship.duties set at = now() - interval '1 day'");
  const again = await tick(h);
  expect(calls(again, "pr_note")).toEqual([expect.objectContaining({ marker: "aidenhq-ship-quiet" })]);
  expect(calls(again, "pr_close")).toEqual([]);
  await h.db.owner.pool.query("update mod_ship.watched set nudged_at = now() - interval '8 days', close_by = now() - interval '1 day'");
  await h.db.owner.pool.query("update mod_ship.duties set at = now() - interval '1 day'");
  expect(calls(await tick(h), "pr_close")).toHaveLength(1);
  const closed = await said(h, `quiet-close:${REPO}#12`, "pr_close", "delivered");
  expect(calls(closed, "pr_note")).toEqual([{ repo: REPO, number: 12, marker: "aidenhq-ship-closed", body: expect.stringContaining("Closing") }]);
  // Paused, the tick does nothing.
  await h.setting("ship_paused", true);
  await h.db.owner.pool.query("update mod_ship.duties set at = now() - interval '1 day'");
  expect(await tick(h)).toEqual([]);
});

test("the branch sweep skips a repository GitHub refuses, sweeps the others and keeps their deletions; a rate limit still ends the sweep until its reset", async () => {
  h = await fresh();
  const repos = ["acme/api", "acme/bad", "acme/web"];
  await h.setting("ship", { defaults: "cautious", repos: Object.fromEntries(repos.map((r) => [r, "cautious"])) });
  await h.facts({ sweepFailRepos: ["acme/bad"] });
  await h.db.owner.pool.query("delete from mod_ship.duties");
  const first = await tick(h);
  expect(calls(first, "branch_delete").map((c) => c.repo)).toEqual(["acme/api", "acme/web"]);
  // The sweep is done for the day; the next one reads the refused repository again.
  expect(await rows(h, "select 1 from mod_ship.duties where name = 'sweep' and wait_until is null")).toHaveLength(1);
  // GitHub's budget used up: the sweep stops at that repository and resumes there.
  await h.facts({ sweepRateLimitedUntil: new Date(Date.now() + 3_600_000).toISOString() });
  await h.db.owner.pool.query("update mod_ship.duties set at = now() - interval '1 day'");
  await h.db.owner.pool.query("delete from mod_ship.sweep_cursor");
  expect(calls(await tick(h), "branch_delete")).toEqual([]);
  expect((await rows(h, "select repo from mod_ship.sweep_cursor"))).toEqual([{ repo: "acme/api" }]);
});

test("a cap holds a PR for a person, and Dependabot is adopted by the repo's setting", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { wakes_per_head: 1 }, dependabot: "failing" } } });
  await h.facts({ dirty: true, author: "dependabot[bot]" });
  const conflicts = tasks(await throughRepair(h, event("pull_request.opened", { number: 11, head: "h1" }, { author: "dependabot[bot]", bot: true })));
  expect((await rows(h, "select via, state, wakes from mod_ship.adoptions"))[0]).toMatchObject({ via: "dependabot", wakes: 1 });
  await taskEvent(h, "task.created", "t11", [`ship:fix:${REPO}#11:h1:g1:conflicts`]);
  await h.facts({ dirty: false, checks: { state: "red", failing: 1 }, author: "dependabot[bot]" });
  await taskEvent(h, "task.done", "t11");
  await feed(h, event("check_run.completed", { head: "h1", prs: [11] }));
  await pastGrace(h);
  const held = await feed(h, event("check_run.completed", { head: "h1", prs: [11] }));
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "capped", wait_why: expect.stringContaining("cap") });
  // A bot author is never assigned.
  expect(calls(held, "pr_assign")).toEqual([]);
});

test("caps judge new fix requests only, and a new hand-off resets the CI rounds", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { wakes_per_head: 1, ci_rounds: 1 } } } });
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.labeled", { number: 23, label: "ship", actor: "maya" }));
  await pastGrace(h);
  const first = tasks(await feed(h, event("check_run.completed", { head: "h1", prs: [23] })));
  expect(first).toHaveLength(1);
  await taskEvent(h, "task.created", "t23", [`ship:fix:${REPO}#23:h1:g1:ci`]);
  // The fix for this head is already asked: a later event waits, and does not hold the PR on the cap.
  expect(await feed(h, event("check_run.completed", { head: "h1", prs: [23] }))).toEqual([]);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("active");
  // The fix's push moves the head: its end re-runs the red once, then the next fix hits the CI-round cap; a fresh hand-off has room again.
  await h.facts({ checks: { state: "red", failing: 1 }, head: "h2" });
  await taskEvent(h, "task.done", "t23");
  await pastGrace(h);
  await feed(h, event("check_run.completed", { head: "h2", prs: [23] }));
  expect(await waitRow(h)).toMatchObject({ wait_code: "capped" });
  const again = await feed(h, event("issue_comment.created", { number: 23, pr: true }, { author: "maya", text: "/ship" }));
  expect(tasks(again)).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#23:h2:g2:ci`] })]);
});

test("a repo Ship is off for records nothing, and the quiet duty respects enabled", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { enabled: false, dependabot: "all", quiet_pr_days: 7 } } });
  expect(await feed(h, event("pull_request.opened", { number: 24 }, { author: "dependabot[bot]", bot: true }))).toEqual([]);
  expect(await rows(h, "select 1 from mod_ship.adoptions")).toEqual([]);
  await feed(h, event("pull_request.opened", { number: 25 }, { author: "zed" }));
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '30 days'");
  expect(calls(await tick(h), "pr_note")).toEqual([]);
});

test("ship's setting is checked whole, what loosens is the owner's, and retired keys are read away", async () => {
  h = await fresh();
  const { validateSettings, plan } = await import("../src/tools.ts");
  expect(validateSettings({ settings: { ship: { repos: { "acme/api": { handoff: "everyone" } } } } })).toMatchObject({ ok: false });
  expect(validateSettings({ settings: { ship: ship } })).toEqual({ ok: true });
  expect(plan({ repo: REPO, change: { handoff: "none" } }, ship, false, []).loosened).toEqual([]);
  expect(plan({ repo: REPO, change: "full" }, ship, false, []).loosened.length).toBeGreaterThan(0);
  expect(plan({ repo: "acme/new", change: "cautious" }, ship, false, []).loosened).toEqual(["acme/new.enabled"]);
  expect(plan({ paused: false }, ship, true, []).loosened).toEqual(["paused"]);
  // A repo a fleet pattern already covers: its own entry also lists it for fleet work (git reach), so adding one is the owner's.
  expect(plan({ repo: "acme/covered", change: "cautious" }, ship, false, ["acme/*"]).loosened).toEqual(["acme/covered.listed"]);
  // S22: turning Dependabot on is the owner's.
  expect(plan({ repo: REPO, change: { dependabot: "failing" } }, ship, false, []).loosened).toEqual([`${REPO}.dependabot`]);
  // A value saved before the cut keeps its repo: the retired caps and workflow actions are dropped, the rest read.
  const old = { repos: { [REPO]: { caps: { wakes_per_head: 2, usd: 5, requeue_on_timeout: 1, same_check_heads: 2 }, actions: [{ on: "merged" }] } } };
  expect(effective(old, REPO, [])?.caps).toEqual({ wakes_per_head: 2, ci_rounds: 3, rounds: 30 });
});

test("the fix wake lists the repo's protected paths under cautious and none under full", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ dirty: true });
  const cautious = tasks(await throughRepair(h, event("pull_request.labeled", { number: 31, label: "ship", actor: "maya" })));
  expect(String(cautious[0]?.body)).toContain("**/bun.lock");
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "full" } });
  const full = tasks(await throughRepair(h, event("pull_request.labeled", { number: 32, label: "ship", actor: "maya" })));
  expect(String(full[0]?.body)).not.toContain("Do not change these paths");
});

test("ship's manifest loads and calls the code host's tools as its own, and reaches code review only for a fork's review and its runs", () => {
  const r = parseManifest(Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!r.ok) throw new Error(JSON.stringify(r));
  const m = r.manifest;
  expect(m.calls).toMatchObject({ as: "ship-engine", migrate_from: "ship" });
  expect(m.calls?.tools?.code_review).toEqual(["code_review_run", "code_review_runs"]);
  expect(Object.keys(m.settings ?? {}).sort()).toEqual(["ship", "ship_fleet", "ship_paused"]);
  expect(m.agents?.["ship-engine"]).toMatchObject({ internal: true });
  const engine = m.agents?.["ship-engine"]?.connections ?? {};
  for (const [c, tools] of Object.entries(m.calls?.tools ?? {})) {
    const held = engine[c] ?? engine[`${c}?`];
    expect(Array.isArray(held) ? tools.filter((t) => !held.includes(t)) : tools).toEqual([]);
  }
  // The github source's designated read, so the kernel hands the module the feed's events.
  expect(Array.isArray(engine.github) ? engine.github : []).toContain("github_issue_read");
  expect(m.agents?.ship?.connections).toEqual({
    ship: ["ship_config", "ship_status", "ship_configure"],
    github: ["github_issue_read", "pr_state", "pr_changes"],
  });
});

test("the push gate asks codehost:facts: an adopted branch answers as Ship's adoption, a stopped one holds, others are not Ship's", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ dirty: true });
  await throughRepair(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  const ask = (branch: string) => op(h as ShipWorld, "codehost:facts", { repo: REPO, branch, task: "t1" });
  // Until the fix task's own `task.created` is seen, no task is the adoption's: every push is refused by the gate (filedOn is empty).
  expect(await ask("agent/1/x")).toEqual({ ship: { task: "t1", filedOn: [], number: 7, generation: 1, expected: "h1", head: "h1", headRef: "agent/1/x", branch: "agent/1/x", current: 1 } });
  const marker = String((await rows(h, "select marker from mod_ship.fixes"))[0]?.marker);
  await taskEvent(h, "task.created", "t1", [marker, "unrelated"]);
  expect(await ask("agent/1/x")).toMatchObject({ ship: { task: "t1", filedOn: ["t1"] } });
  expect(await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x" })).toMatchObject({ ship: { hold: { kind: "no-task" } } });
  expect(await ask("agent/9/other")).toEqual({});
  // A wait for a person (here the code host's refusal) is no hold: the push gate reads the one decision, and the fix tasks push.
  await h.db.owner.pool.query("update mod_ship.adoptions set wait_code = 'verdict_fail', wait_why = 'GitHub refused the merge' where number = 7");
  expect(await ask("agent/1/x")).not.toMatchObject({ ship: { hold: expect.anything() } });
  // A fork's PR that needs a fresh hand-off refuses every push, with its reason.
  await h.db.owner.pool.query("update mod_ship.adoptions set needs_handoff = 'a new commit came from the fork, so it needs a new hand-off' where number = 7");
  expect(await ask("agent/1/x")).toMatchObject({ ship: { hold: { kind: "fork", reason: expect.stringContaining("new hand-off") } } });
  await h.db.owner.pool.query("update mod_ship.adoptions set needs_handoff = null where number = 7");
  await feed(h, event("pull_request.labeled", { number: 7, label: "ship:stop", actor: "maya" }));
  expect(await ask("agent/1/x")).toMatchObject({ ship: { hold: { kind: "stopped" } } });
});

test("a merge waits for the code host's verdict and follows the tier's rule; the push gate holds while paused or another PR shares the branch", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { by_tier: { sensitive: { merge: "off" } } } } });
  // Green checks but code review pending: the code host says wait, so no merge is asked.
  await h.facts({ review: { passed: false, open_findings: 0 }, tier: "sensitive" });
  expect(without(await feed(h, event("pull_request.labeled", { number: 30, label: "ship", actor: "maya" })), "pr_note")).toEqual([]);
  // Ready now, but the sensitive tier's merge (pr_state's own tier) is a person's.
  await h.facts({ tier: "sensitive" });
  expect(without(await feed(h, event("status", { head: "h1", prs: [30] })), "pr_note")).toEqual([]);
  await h.facts({ tier: "standard" });
  expect(without(await feed(h, event("check_run.completed", { head: "h1", prs: [30] })), "pr_note")).toEqual([merge(30, "h1")]);
  const ask = (open: { number: number; repo: string }[]) => op(h as ShipWorld, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1", open });
  expect(await ask([{ number: 30, repo: REPO }])).toMatchObject({ ship: { number: 30 } });
  expect(await ask([{ number: 30, repo: REPO }, { number: 31, repo: REPO }])).toEqual({});
  await h.setting("ship_paused", true);
  expect(await ask([{ number: 30, repo: REPO }])).toMatchObject({ ship: { hold: { kind: "paused" } } });
  // Paused, a stop still lands: resuming finds the PR stopped.
  await feed(h, event("pull_request.labeled", { number: 30, label: "ship:stop", actor: "maya" }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("stopped");
});

test("the Ship page is a served view over tools and settings Ship declares, and its reads answer", async () => {
  h = await fresh();
  // The Board registers `page` with its page routes; this world has no Board.
  h.host.registerOpNamespace("page", z.string().regex(/^[a-z][a-z0-9-]{0,30}$/));
  const r = parseManifest(Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!r.ok) throw new Error(JSON.stringify(r));
  const page = r.manifest.pages?.ship;
  expect(page).toMatchObject({ connection: "ship", view: "ui://ship/page" });
  const tools = r.manifest.connections?.ship?.tools;
  for (const t of page?.tools ?? []) expect([...(tools?.read ?? []), ...(tools?.write ?? [])]).toContain(t);
  for (const k of page?.settings ?? []) expect(Object.keys(r.manifest.settings ?? {})).toContain(k);
  const view = (await op(h, "page:ship", {})) as { contents: { uri: string; mimeType: string; text: string }[] };
  expect(view.contents[0]).toMatchObject({ uri: "ui://ship/page", mimeType: "text/html;profile=mcp-app" });
  expect(view.contents[0]?.text).toContain("/*kit:css*/");
  expect(view.contents[0]?.text).toContain("/*kit:js*/");
  await expect(op(h, "page:nope", {})).rejects.toThrow("no page");
  // The page's two reads: the repos' effective settings and what is on hold with why.
  await h.setting("ship", ship);
  const call = async (tool: string) => {
    const x = await h!.host.workers.invoke("ship", `tool:ship.${tool}`, {}, 20_000, { bound: { connection: "ship", account: "default" } });
    if (!("ok" in x)) throw new Error(x.why);
    return x.value as Record<string, unknown>;
  };
  expect(await call("ship_config")).toMatchObject({ paused: false, problems: [], repos: { [REPO]: { enabled: true } } });
  expect(await call("ship_status")).toMatchObject({ paused: false, holds: [], defaults: { preset: "cautious" }, repos: [{ repo: REPO, removable: true, preset: "cautious", enabled: true, handoff: expect.any(String), inherits: false }] });
  // The owner's page takes its last edit back with an empty call: the proposal clears.
  expect(await call("ship_propose")).toEqual({ changes: [], _aidenhq: { settings_change: [] } });
});

test("ship_configure's owner-only forms: the owner's page proposes add, remove, edits and reset; an agent's check refuses add and remove and loosening, and pins what it tightens", async () => {
  h = await fresh();
  const x = h;
  await x.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { rounds: 5 } }, "acme/web": "cautious" } });
  // The owner's own page call (no attempt) only proposes, as one typed settings change.
  const page = async (args: unknown) => {
    const r = await x.host.workers.invoke("ship", "tool:ship.ship_propose", args, 20_000, { bound: { connection: "ship", account: "default" } });
    return "ok" in r ? (r.value as { changes: string[]; _aidenhq: { settings_change: { key: string; value: Record<string, unknown> & { repos: Record<string, unknown> } }[] } }) : r.why;
  };
  const added = await page({ repo: "acme/new", add: true, change: "full" });
  expect(added).toMatchObject({ changes: ["acme/new: added to Ship"], _aidenhq: { settings_change: [{ key: "ship", value: { repos: { "acme/new": "full" } } }] } });
  // The repository as people paste it: the setting keeps owner/name; another host is refused with an example.
  expect(await page({ repo: " https://github.com/acme/new/ ", add: true, change: "full" })).toEqual(added);
  expect(await page({ edits: { repos: { "https://github.com/acme/web.git": "full" } } })).toMatchObject({ changes: ["acme/web changed"], _aidenhq: { settings_change: [{ key: "ship", value: { repos: { "acme/web": "full" } } }] } });
  expect(await page({ repo: "https://gitlab.com/acme/new", add: true })).toContain("for example acme/api or https://github.com/acme/api");
  const removed = await page({ repo: "acme/web", remove: true });
  expect(Object.keys((removed as { _aidenhq: { settings_change: { value: { repos: object } }[] } })._aidenhq.settings_change[0]?.value.repos ?? {})).toEqual([REPO]);
  const edited = await page({ edits: { repos: { [REPO]: { reset: ["caps.rounds"] }, "acme/web": "full" }, paused: true } });
  expect(edited).toMatchObject({ changes: [`${REPO} changed`, "acme/web changed", "ship paused"], _aidenhq: { settings_change: [{ key: "ship", value: { repos: { [REPO]: {}, "acme/web": "full" } } }, { key: "ship_paused", value: true }] } });
  // An agent's attempt goes through hook:args first.
  const ref = { ws: x.ws, agent: crypto.randomUUID(), task: crypto.randomUUID(), attempt: "a1", fence: 1, authority: "owner" };
  const check = async (args: unknown) => {
    const r = await x.host.workers.invoke("ship", "hook:args", { connection: "ship", tool: "ship_configure", args }, 20_000, { ref: ref as never });
    if (!("ok" in r)) throw new Error(r.why);
    return r.value as { refuse?: string; args?: { settings: Record<string, unknown>; base: Record<string, number> } };
  };
  expect((await check({ repo: "acme/new", add: true })).refuse).toContain("owner's");
  expect((await check({ repo: REPO, remove: true })).refuse).toContain("owner's");
  expect((await check({ repo: REPO, change: null })).refuse).toContain("removing a repo");
  // Resetting a lowered cap back to the preset raises it: the owner's.
  expect((await check({ repo: REPO, change: { reset: ["caps.rounds"] } })).refuse).toContain("loosens ");
  expect((await check({ edits: { repos: { [REPO]: { reset: ["caps.rounds"] } } } })).refuse).toContain("loosens ");
  // A tightening edit is pinned to the values and revisions it was computed from.
  const tight = await check({ edits: { repos: { [REPO]: { caps: { rounds: 2 } } }, paused: true } });
  expect(tight.refuse).toBeUndefined();
  expect(tight.args).toMatchObject({ settings: { ship: { repos: { [REPO]: { caps: { rounds: 2 } } } }, ship_paused: true }, base: { ship: expect.any(Number), ship_paused: expect.any(Number) } });
});

test("a hand-off is judged on the PR GitHub reads now: a fork found there is declined, and the author is the PR's, not who handed it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // The label event says nothing of a fork: the PR read does, and its author doesn't let maintainers push.
  await h.facts({ fork: true, canModify: false });
  const declined = await feed(h, event("pull_request.labeled", { number: 60, label: "ship", actor: "maya" }, { author: "maya" }));
  expect(calls(declined, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("Allow edits by maintainers") })]);
  expect(await rows(h, "select 1 from mod_ship.adoptions")).toEqual([]);
  // maya labels zed's PR: zed is its author, so maya's comments count and a hold assigns zed.
  await h.facts({ review: { passed: false, open_findings: 0 }, member_comments: 1 });
  await feed(h, event("pull_request.labeled", { number: 61, label: "ship", actor: "maya" }, { author: "maya" }));
  expect((await rows(h, "select author from mod_ship.adoptions where number = 61"))[0]?.author).toBe("zed");
  expect((await h.asked()).at(-1)).toMatchObject({ number: 61, comments: { author: "zed" } });
  await h.db.owner.pool.query("update mod_ship.fixes set run = 'ended'");
  await h.facts({ mergeFail: "GitHub won't merge it (blocked by a branch rule)" });
  expect(calls(await feed(h, event("status", { head: "h1", prs: [61] })), "pr_assign")).toEqual([{ repo: REPO, number: 61, login: "zed" }]);
});

test("the merge a pass asks keeps its ref, so its outcome reaches Ship, and a replayed delivery asks nothing twice", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  const opened = event("pull_request.opened", { number: 62, head: "h1" }, { author: "aidenhq" });
  const first = await feed(h, opened);
  expect(first.map((x) => x.tool)).toEqual(["pr_merge"]);
  expect(first[0]?.ref).toBe("merge:acme/api#62@h1");
  expect(await feed(h, opened)).toEqual([]);
});

test("the baseline snapshot rounds every adoption and starts quiet watches for the people's PRs open then", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  await feed(h, event("pull_request.labeled", { number: 70, label: "ship", actor: "maya" }));
  expect(await snapshot(h, [entry(70, "h1", { author: "zed" }), entry(71, "h7", { author: "Ann", draft: true }), entry(72, "h8", { author: "renovate[bot]" }), entry(73, "h9", { author: "aidenhq" })], { reason: "baseline" })).toEqual([]);
  // The snapshot makes the adoption due, and the pass it wakes rounds it at once.
  expect(await rows(h, "select d.next_at > now() as rounded, wait_code from mod_ship.adoptions join mod_ship.due d using (repo, number)")).toEqual([{ rounded: true, wait_code: "checks_running" }]);
  expect(await rows(h, "select number, author, draft from mod_ship.watched order by number")).toEqual([
    { number: 70, author: "zed", draft: false },
    { number: 71, author: "ann", draft: true },
    { number: 73, author: "aidenhq", draft: false },
  ]);
  // The tick rounds the due adoption; a fleet task's PR read at the quiet duty leaves the watch.
  await h.facts({ task: "t9", checks: { state: "red", failing: 1 } });
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '20 days' where number = 73");
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() where number <> 73");
  await h.db.owner.pool.query("update mod_ship.due set next_at = now()");
  await tick(h);
  expect(await rows(h, "select next_at > now() as rounded from mod_ship.due")).toEqual([{ rounded: true }]);
  expect(await rows(h, "select number from mod_ship.watched order by number")).toEqual([{ number: 70 }, { number: 71 }]);
});

test("the quiet duty leaves a PR waiting on a reviewer alone, and closes only past the date its reminder named", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 30 } } });
  await feed(h, event("pull_request.opened", { number: 80 }, { author: "zed" }));
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '40 days'");
  const due = () => h!.db.owner.pool.query("update mod_ship.duties set at = now() - interval '1 day'");
  // Ready and green, nothing left to its author: no nudge. A review asked of someone: none either, red or not.
  await h.facts({});
  expect(calls(await tick(h), "pr_note")).toEqual([]);
  await due();
  await h.facts({ checks: { state: "red", failing: 1 }, reviewRequested: true });
  expect(calls(await tick(h), "pr_note")).toEqual([]);
  // Changes requested of its author: nudged, naming 30 days.
  await due();
  await h.facts({ changesRequested: true });
  expect(calls(await tick(h), "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("closed in 30 more days") })]);
  // The owner lowers the quiet period to 7 days: the close still waits for the date the reminder named.
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  await h.db.owner.pool.query("update mod_ship.watched set nudged_at = now() - interval '8 days'");
  await due();
  expect(calls(await tick(h), "pr_close")).toEqual([]);
  await h.db.owner.pool.query("update mod_ship.watched set close_by = now() - interval '1 minute'");
  await due();
  expect(calls(await tick(h), "pr_close")).toHaveLength(1);
});

test("a re-run of stuck jobs GitHub refused starts no hold: the PR merges once its checks pass, and the probe is asked again later", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  await feed(h, event("pull_request.opened", { number: 81, head: "h1" }, { author: "aidenhq" }));
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '21 minutes'");
  expect(calls(await feed(h, event("status", { head: "h1", prs: [81] })), "pr_rerun")).toHaveLength(1);
  await said(h, `unwedge:${REPO}#81@h1`, "pr_rerun", "refused", "no stuck job");
  await h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '21 minutes' where kind = 'unwedge'");
  // Still running: no hold; asked again, since the last one did not happen.
  expect(calls(await feed(h, event("status", { head: "h1", prs: [81] })), "pr_rerun")).toHaveLength(1);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("active");
  await h.facts({ task: "t1" });
  expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [81] })), "pr_merge")).toHaveLength(1);
});

test("a retargeted PR does not merge at its old head: the update's new head, or GitHub's word that nothing is to bring in, ends the wait", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", retarget: true });
  await feed(h, event("pull_request.opened", { number: 82, head: "h1" }, { author: "aidenhq" }));
  await h.facts({ task: "t1" });
  const asked = await feed(h, event("pull_request.edited", { number: 82 }));
  expect(asked).toContainEqual(expect.objectContaining({ tool: "pr_update_branch", ref: `update:${REPO}#82@h1` }));
  // Green and clean at the old head: still no merge while the update is pending.
  expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [82] })), "pr_merge")).toEqual([]);
  // GitHub: nothing new to bring in. The normal path runs, and it merges.
  expect(calls(await said(h, `update:${REPO}#82@h1`, "pr_update_branch", "failed", "the vendor refused the write: 422 {\"message\":\"There are no new commits on the base branch.\"}"), "pr_merge")).toHaveLength(1);
  // Another PR: GitHub refuses the update for another reason, so a person is told (until a new head or hand-off).
  await h.facts({ task: "t2", retarget: true });
  await feed(h, event("pull_request.opened", { number: 83, head: "h1" }, { author: "aidenhq" }));
  await h.facts({ task: "t2" });
  await feed(h, event("pull_request.edited", { number: 83 }));
  await said(h, `update:${REPO}#83@h1`, "pr_update_branch", "failed", "the vendor refused the write: 403 Resource not accessible");
  expect(await waitRow(h, 83)).toMatchObject({ state: "active", wait_code: "update_refused", wait_why: expect.stringContaining("403 Resource not accessible") });
  // A third: the update lands, and the new head (with the base in) merges.
  await h.facts({ task: "t3", retarget: true });
  await feed(h, event("pull_request.opened", { number: 84, head: "h1" }, { author: "aidenhq" }));
  await h.facts({ task: "t3" });
  await feed(h, event("pull_request.edited", { number: 84 }));
  await h.facts({ task: "t3", head: "h2" });
  expect(calls(await feed(h, event("pull_request.synchronize", { number: 84 })), "pr_merge")).toEqual([{ repo: REPO, number: 84, head: "h2", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
});

test("a PR GitHub won't queue as part of a stack is asked again through the stack API, and a refusal of that too is asked again hourly", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", queue: true });
  expect(await feed(h, event("pull_request.opened", { number: 85, head: "h1" }, { author: "aidenhq" }))).toEqual([merge(85, "h1")]);
  const refusal = 'the vendor refused the write: 200 {"errors":[{"message":"This pull request is part of a stack and must be enqueued using the asynchronous merge REST API."}]}';
  const again = await said(h, `merge:${REPO}#85@h1`, "pr_merge", "failed", refusal);
  // The next round asks the same head once more with `stack`: the code host sends it through the async merge API as the owner. No hold, no note.
  expect(calls(again, "pr_merge")).toEqual([{ repo: REPO, number: 85, head: "h1", stack: "merge_queue", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  expect(calls(again, "pr_note")).toEqual([]);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]).toEqual({ state: "active" });
  // GitHub refused that too: like any refused merge it may lift with no new commit, so it is asked again hourly and the fleet hears of it.
  const held = await said(h, `merge-stack:${REPO}#85@h1`, "pr_merge", "failed", 'the vendor refused the write: 403 {"message":"Enqueuer is not authorized to merge"}');
  expect(calls(held, "pr_merge")).toEqual([]);
  expect((await rows(h, "select state, refused from mod_ship.adoptions"))[0]).toEqual({ state: "active", refused: expect.stringContaining("Enqueuer is not authorized") });
});

test("everything blocking at one moment goes to the Engineer as one task", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ dirty: true, checks: { state: "red", failing: 1 }, member_comments: 2 });
  const out = await throughRepair(h, event("pull_request.labeled", { number: 71, label: "ship", actor: "maya" }));
  expect(tasks(out)).toEqual([expect.objectContaining({ title: expect.stringContaining("fix conflicts and ci and review"), markers: [`ship:fix:${REPO}#71:h1:g1:conflicts+ci+review`] })]);
  expect((await rows(h, "select rounds from mod_ship.adoptions"))[0]?.rounds).toBe(1);
});

test("a failing approval check is no CI work: one smaller retry, then the dismissal and a hold for a person", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const failing = { pass: false, why: "a change since maya's approval needs a person" };
  await h.carry({ status: { reason: "substantive" }, verify: failing });
  await h.facts({ approved: true, holds: "fail" });
  const first = await feed(h, event("pull_request.labeled", { number: 72, label: "ship", actor: "maya" }));
  expect(calls(first, "pr_rerun")).toEqual([]);
  expect(tasks(first)).toEqual([expect.objectContaining({ title: expect.stringContaining("fix carry"), markers: [`ship:fix:${REPO}#72:h1:g1:carry`], body: expect.stringContaining("as small as it can be") })]);
  await taskEvent(h, "task.created", "t72", [`ship:fix:${REPO}#72:h1:g1:carry`]);
  // The retry pushed h2 and the check still fails: its task ends, and the uncovered approvals are dismissed, once, and a person is asked.
  await h.facts({ approved: true, holds: "fail", head: "h2" });
  const second = await taskEvent(h, "task.done", "t72");
  expect(tasks(second)).toEqual([]);
  expect(calls(second, "approval_carry_dismiss")).toEqual([{ repo: REPO, number: 72, head: "h2" }]);
  expect(second).toContainEqual(dismiss(72, "h2"));
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "reapprove" });
  // A person's approval is all that is left and nobody is asked: Ship asks GitHub for a relevant review itself, once at this head.
  expect(calls(second, "pr_request_review")).toEqual([{ repo: REPO, number: 72, head: "h2" }]);
  // The dismissal did not land: it is asked again once its wait (ten minutes, doubling) is over, never taken as done.
  await said(h, `dismiss:${REPO}#72@h2`, "approval_carry_dismiss", "failed", "the vendor refused the write: 502");
  expect(calls(await tick(h), "approval_carry_dismiss")).toEqual([]);
  await h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '11 minutes' where number = 72 and kind = 'dismiss'");
  await dueNow(h, 72);
  expect(calls(await tick(h), "approval_carry_dismiss")).toEqual([{ repo: REPO, number: 72, head: "h2" }]);
  await said(h, `dismiss:${REPO}#72@h2~2`, "approval_carry_dismiss", "delivered");
  await dueNow(h, 72);
  expect(calls(await tick(h), "approval_carry_dismiss")).toEqual([]);
  // A fresh approval lands at the same head, and the check passes: the PR resumes with no new hand-off and merges (verified).
  await h.carry({ status: { reason: "ok" } });
  await h.facts({ approved: true, holds: "pass", head: "h2" });
  const resumed = await feed(h, event("pull_request_review.submitted", { number: 72, state: "APPROVED", head: "h2" }));
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: null });
  expect(without(resumed, "pr_note")).toEqual([merge(72, "h2")]);
  expect((await h.carried()).verifies.at(-1)).toEqual({ repo: REPO, number: 72, head: "h2" });
});

test("the observe context never makes work: neutral beside green, Ship merges as before and never dismisses", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ holds: "observe", approved: true });
  const out = await feed(h, event("pull_request.labeled", { number: 73, label: "ship", actor: "maya" }));
  expect(without(out, "pr_note")).toEqual([merge(73, "h1")]);
  expect(tasks(out)).toEqual([]);
  expect((await h.carried()).dismissals).toEqual([]);
});

test("Ship re-checks the approval verdict right before it merges: a changed binding sends nothing, a matching one merges once", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ approved: true, holds: "pass" });
  await h.carry({ verify: { pass: false, why: "the approval check does not match the pull request as it stands now" } });
  const stale = await feed(h, event("pull_request.labeled", { number: 74, label: "ship", actor: "maya" }));
  expect(without(stale, "pr_note")).toEqual([]);
  expect((await h.carried()).verifies).toEqual([{ repo: REPO, number: 74, head: "h1" }]);
  await h.carry({ verify: { pass: true, why: "ok" } });
  const matching = await feed(h, event("check_run.completed", { head: "h1", prs: [74] }));
  expect(without(matching, "pr_note")).toEqual([merge(74, "h1")]);
});

test("a judge outage is not carry work: Ship idles, and the PR merges once the check passes", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.carry({ status: { reason: "outage" }, verify: { pass: false, why: "the approval checker could not rate the change" } });
  await h.facts({ approved: true, holds: "fail" });
  const idle = await feed(h, event("pull_request.labeled", { number: 75, label: "ship", actor: "maya" }));
  expect(without(idle, "pr_note")).toEqual([]);
  expect((await h.carried()).dismissals).toEqual([]);
  await h.carry({ status: { reason: "ok" }, verify: { pass: true, why: "ok" } });
  await h.facts({ approved: true, holds: "pass" });
  expect(without(await feed(h, event("check_run.completed", { head: "h1", prs: [75] })), "pr_note")).toEqual([merge(75, "h1")]);
});

test("open review threads: one fix names them, and after its push Ship resolves each once and merges nothing while one is open", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ holds: "pass", threads: [{ id: "T1", comment: 101 }, { id: "T2", comment: 102 }] });
  const first = await feed(h, event("pull_request.labeled", { number: 76, label: "ship", actor: "maya" }));
  expect(tasks(first)).toEqual([expect.objectContaining({ title: expect.stringContaining("fix review"), body: expect.stringContaining("101, 102") })]);
  // While that task has not pushed, nothing is resolved: the threads wait for their fix.
  expect(calls(await feed(h, event("pull_request_review_comment.created", { number: 76 })), "pr_resolve_thread")).toEqual([]);
  // A push that came while the task was still open is not its answer: nothing is resolved, and no second task is filed.
  await h.facts({ holds: "pass", threads: [{ id: "T1", comment: 101 }, { id: "T2", comment: 102 }], head: "h2" });
  const meanwhile = await feed(h, event("pull_request.synchronize", { number: 76, head: "h2" }));
  expect(tasks(meanwhile)).toEqual([]);
  expect(calls(meanwhile, "pr_resolve_thread")).toEqual([]);
  // A task that ended with no push of its own answered nothing: no thread is resolved (they stay its, should it reopen).
  await h.db.owner.pool.query("update mod_ship.fixes set run = 'ended'");
  expect(calls(await feed(h, event("pull_request_review_comment.created", { number: 76 })), "pr_resolve_thread")).toEqual([]);
  // Once the task ended with its push landed (the kernel's receipt), its threads are resolved.
  await h.db.owner.pool.query("update mod_ship.fixes set run = 'idle', at = now()");
  await h.db.owner.pool.query("update mod_ship.fixes set run = 'ended', pushed = 'h2'");
  const pushed = await feed(h, event("pull_request_review_comment.created", { number: 76 }));
  expect(tasks(pushed)).toEqual([]);
  expect(await h.resolved()).toEqual([]);
  expect(calls(pushed, "pr_resolve_thread")).toEqual([{ repo: REPO, number: 76, comment: 101 }, { repo: REPO, number: 76, comment: 102 }]);
  expect(without(pushed, "pr_note", "pr_resolve_thread")).toEqual([]);
  // Asked once per head. A thread nobody was asked to answer (one added since) is asked for, not resolved.
  expect(calls(await feed(h, event("pull_request_review_comment.created", { number: 76 })), "pr_resolve_thread")).toEqual([]);
  await h.facts({ holds: "pass", threads: [{ id: "T4", comment: 104 }], head: "h3" });
  const added = await feed(h, event("pull_request.synchronize", { number: 76, head: "h3" }));
  expect(calls(added, "pr_resolve_thread")).toEqual([]);
  expect(tasks(added)).toEqual([expect.objectContaining({ body: expect.stringContaining("104") })]);
  // One the token can't resolve, once its fix landed, is a person's.
  await h.db.owner.pool.query("update mod_ship.fixes set run = 'ended', pushed = 'h4'");
  await h.facts({ holds: "pass", threads: [{ id: "T4", comment: 104, canResolve: false }], head: "h4" });
  await feed(h, event("pull_request.synchronize", { number: 76, head: "h4" }));
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "threads_unresolvable", wait_why: expect.stringContaining("resolve") });
});

test("without the approval check an open thread is no work: a ready PR merges as it always did", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ threads: [{ id: "T9", comment: 109 }] });
  const out = await feed(h, event("pull_request.labeled", { number: 78, label: "ship", actor: "maya" }));
  expect(without(out, "pr_note")).toEqual([merge(78, "h1")]);
  expect(tasks(out)).toEqual([]);
});

test("a failed approval check the module no longer enforces is an old result: Ship merges, as after the teardown order", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.carry({ verify: { pass: true, why: "approval carry-forward is not on for this repository" }, status: { reason: "substantive" } });
  await h.facts({ approved: true, holds: "fail" });
  const out = await feed(h, event("pull_request.labeled", { number: 79, label: "ship", actor: "maya" }));
  expect(tasks(out)).toEqual([]);
  expect(without(out, "pr_note")).toEqual([merge(79, "h1")]);
  expect((await h.carried()).dismissals).toEqual([]);
});

test("the stack ask goes through the round's gates: a paused Ship, or a head that moved, files nothing", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", queue: true });
  expect(await feed(h, event("pull_request.opened", { number: 86, head: "h1" }, { author: "aidenhq" }))).toEqual([merge(86, "h1")]);
  const refusal = 'the vendor refused the write: 200 {"errors":[{"message":"This pull request is part of a stack and must be enqueued using the asynchronous merge REST API."}]}';
  await h.setting("ship_paused", true);
  expect(calls(await said(h, `merge:${REPO}#86@h1`, "pr_merge", "failed", refusal), "pr_merge")).toEqual([]);
  await h.setting("ship_paused", false);
  // Lifted, the next round asks at that head with the stack ask (the refusal was kept).
  expect((await rows(h, "select stack_head from mod_ship.adoptions where number = 86"))[0]).toEqual({ stack_head: "h1" });
  // The branch stopped needing a queue: the plain ask again, never a queue-only one.
  await h.facts({ task: "t1", queue: false });
  expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [86] })), "pr_merge")).toEqual([{ repo: REPO, number: 86, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  // A new head asks the plain way again: the stack ask belongs to the head GitHub refused.
  await h.facts({ task: "t1", head: "h2" });
  expect(calls(await feed(h, event("pull_request.synchronize", { number: 86 })), "pr_merge")).toEqual([{ repo: REPO, number: 86, head: "h2", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
});

