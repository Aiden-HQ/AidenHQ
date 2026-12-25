import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest, z } from "@aidenhq/core-sdk";
import { effective } from "../src/settings.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";
import { nextPos, REPO, type Out, event, op, delivered, feed, entry, snapshot, taskEvent, taskEventWith, tick, RUNNING, LEFTOVERS, checkFinished, throughRepair, rows, waitRow, dueNow, ship, calls, tasks, without, merge, pastGrace, said, outcome, dueIn } from "./ship-helpers.ts";

// Ship's journeys, part 1 of 3 (one file runs its journeys one at a time, so the parts run side by side). One world for the file, with the approval-carry stand-in installed (a journey that never touches it is unaffected), reset before each
// journey; journeys use their own PR numbers.
const fresh = sharedWorld<ShipWorld, [bare?: "bare"]>((bare?: "bare") => shipWorld({ carry: !bare }), resetShipWorld, { key: (bare?: "bare") => bare ?? "" });
let h: ShipWorld;

test("an adopted PR's red checks are re-run once, then fixed through `aidenhq publish`, and it merges once green", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // A member's `ship` label adopts the PR; red checks are re-run once at the head before the Engineer is woken.
  await h.facts({ checks: { state: "red", failing: 2 } });
  const first = await feed(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  expect(calls(first, "pr_rerun")).toEqual([{ repo: REPO, number: 7, head: "h1" }]);
  expect(tasks(first)).toEqual([]);
  // Within the re-run's grace nothing more; past it, still red: one keyed fix task, and never a second re-run at this head.
  expect(without(await feed(h, event("check_run.completed", { head: "h1", prs: [7] })), "pr_note")).toEqual([]);
  await pastGrace(h);
  const fix = await feed(h, event("check_run.completed", { head: "h1", prs: [7] }));
  expect(calls(fix, "pr_rerun")).toEqual([]);
  expect(tasks(fix)).toEqual([expect.objectContaining({ agent: "engineer", title: expect.stringContaining("fix ci"), markers: [`ship:fix:${REPO}#7:h1:g1:ci`], body: expect.stringContaining("aidenhq publish") })]);
  await taskEvent(h, "task.created", "t7", [`ship:fix:${REPO}#7:h1:g1:ci`]);
  expect(await feed(h, event("check_run.completed", { head: "h1", prs: [7] }))).toEqual([]);
  // The Engineer pushed h2 and its checks went green: the task is still at work, so Ship waits for its end, then merges.
  await h.facts({ head: "h2" });
  const greenEvent = event("check_run.completed", { head: "h2", prs: [7] });
  expect(without(await feed(h, greenEvent), "pr_note")).toEqual([]);
  const green = await taskEvent(h, "task.done", "t7");
  expect(without(green, "pr_note")).toEqual([merge(7, "h2")]);
  // Paused, a replay of that delivery no longer carries Ship's own writes.
  await h.setting("ship_paused", true);
  expect(await feed(h, greenEvent)).toEqual([]);
  await h.setting("ship_paused", false);
  expect(await feed(h, event("status", { head: "h2", prs: [7] }))).toEqual([]);
  // S45: a delivered position replays what it returned (the event's own part: its round was the work pass's), and files no second task.
  const again = event("pull_request.synchronize", { number: 7, head: "h3" });
  await h.facts({ head: "h3", checks: { state: "red", failing: 1 } });
  await pastGrace(h);
  expect(calls(await feed(h, again), "pr_rerun")).toHaveLength(1);
  expect(await feed(h, again)).toEqual([]);
  expect(await rows(h, "select count(*)::int as n from mod_ship.asks where head = 'h3'")).toEqual([{ n: 1 }]);
  await h.facts({ head: "h3", state: "merged" });
  await feed(h, event("pull_request.closed", { number: 7, merged: true }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("closed");
}, 60_000);

// The code host judges the head's checks whole (`check_summary`); a rollup it could not read to its end is no CI failure to work.
test("a cut rollup asks for no CI work, however red its readable part looks", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "red", failing: 1 }, checksCut: true });
  const out = await feed(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  expect(calls(out, "pr_rerun")).toEqual([]);
  expect(tasks(out)).toEqual([]);
}, 60_000);

test("an incomplete check list never makes a quiet PR the author's work to nudge or close", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  // The red on the readable page may be superseded by a run past the cut: not the author's to fix, so the watch leaves it alone.
  await h.facts({ checks: { state: "red", failing: 1 }, checksCut: true });
  await feed(h, event("pull_request.opened", { number: 12 }, { author: "Zed" }));
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '8 days'");
  const out = await tick(h);
  expect(calls(out, "pr_note")).toEqual([]);
}, 60_000);

test("a member's PR gets a status note at hand-off and a new one only when Ship's state changes, and a fleet PR none", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const handed = await feed(h, event("pull_request.labeled", { number: 40, label: "ship", actor: "maya" }));
  expect(calls(handed, "pr_note")).toEqual([{ repo: REPO, number: 40, marker: "aidenhq-ship", body: expect.stringContaining("taking this pull request to merge") }]);
  // Still waiting: nothing to say again.
  expect(await feed(h, event("status", { head: "h1", prs: [40] }))).toEqual([]);
  await h.facts({});
  const merging = await feed(h, event("check_run.completed", { head: "h1", prs: [40] }));
  expect(calls(merging, "pr_note")).toEqual([expect.objectContaining({ marker: "aidenhq-ship", body: expect.stringContaining("asked to merge") })]);
  // The hand-off is acknowledged once: a later fix round says nothing of its own, and the last status stands, so a merge asked again
  // at the fixed head is no change either.
  await h.facts({ head: "h2", checks: { state: "red", failing: 1 } });
  expect(calls(await feed(h, event("pull_request.synchronize", { number: 40, head: "h2" })), "pr_note")).toEqual([]);
  await pastGrace(h);
  const fixing = await feed(h, event("check_run.completed", { head: "h2", prs: [40] }));
  expect(tasks(fixing)).toEqual([expect.objectContaining({ title: expect.stringContaining("fix ci") })]);
  expect(calls(fixing, "pr_note")).toEqual([]);
  await taskEvent(h, "task.created", "t40", [`ship:fix:${REPO}#40:h2:g1:ci`]);
  await h.facts({ head: "h3" });
  expect(without(await feed(h, event("check_run.completed", { head: "h3", prs: [40] })), "pr_note")).toEqual([]);
  const again = await taskEvent(h, "task.done", "t40");
  expect(without(again, "pr_note")).toEqual([merge(40, "h3")]);
  expect(calls(again, "pr_note")).toEqual([]);
  // Paused, then resumed into a fix round: the note says Ship works it again, once.
  await h.facts({ head: "h3", labels: ["ship:stop"] });
  const stopping = [...(await feed(h, event("pull_request.labeled", { number: 40, label: "ship:stop", actor: "maya" }))), ...(await feed(h, event("check_run.completed", { head: "h3", prs: [40] })))];
  expect(calls(stopping, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("paused") })]);
  await h.facts({ head: "h4", labels: [], checks: { state: "red", failing: 1 } });
  const unpaused = await feed(h, event("pull_request.unlabeled", { number: 40, label: "ship:stop" }));
  await pastGrace(h);
  const resumed = [...unpaused, ...(await feed(h, event("check_run.completed", { head: "h4", prs: [40] })))];
  expect(calls(resumed, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("taking this pull request to merge") })]);
  expect(calls(await feed(h, event("check_run.completed", { head: "h4", prs: [40] })), "pr_note")).toEqual([]);
  // A new hand-off is acknowledged again, once.
  await h.facts({ head: "h3", checks: { state: "pending", failing: 0 } });
  const rehanded = await feed(h, event("issue_comment.created", { number: 40, pr: true }, { author: "maya", text: "/ship" }));
  expect(calls(rehanded, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("taking this pull request to merge") })]);
  // A fleet task PR is adopted silently.
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  expect(await feed(h, event("pull_request.opened", { number: 41, head: "h1" }, { author: "aidenhq" }))).toEqual([]);
});

test("a PR the kernel opened for the owner's app code is adopted when it opens, as a fleet task's is, whoever the code host made its author, and is never watched as a quiet one", async () => {
  h = await fresh();
  // Every person's PR is handed over here: the app's own is still adopted as the install's own, once.
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { handoff: "all" } } });
  // Published, no task, authored by a person (the owner's own sign-in made it where the App was not installed): adopted at once, silently.
  await h.facts({ published: true, checks: { state: "pending", failing: 0 } });
  expect(await feed(h, event("pull_request.opened", { number: 45, head: "h1" }, { author: "mudit" }))).toEqual([]);
  expect(await rows(h, "select number, state, via, task from mod_ship.adoptions where number = 45")).toEqual([{ number: 45, state: "active", via: "task", task: null }]);
  expect(await rows(h, "select number from mod_ship.watched where number = 45")).toEqual([]);
  // The code host's word that it opened (the feed may only baseline a repository first read after the PR opened) adopts it, once: the feed's own opening then adds nothing.
  await h.facts({ published: true, checks: { state: "pending", failing: 0 } });
  const codehost = (number: number) => ({ ...event("codehost.pr_changed", { number, change: "opened", head: "h1" }, { author: "" }) });
  expect(await feed(h, codehost(47))).toEqual([]);
  expect(await rows(h, "select state, via, generation from mod_ship.adoptions where number = 47")).toEqual([{ state: "active", via: "task", generation: 1 }]);
  expect(await feed(h, event("pull_request.opened", { number: 47, head: "h1" }, { author: "mudit" }))).toEqual([]);
  expect(await rows(h, "select via, generation from mod_ship.adoptions where number = 47")).toEqual([{ via: "task", generation: 1 }]);
  // Not the install's own: the code host's word alone adopts nothing.
  await h.facts({ published: false, checks: { state: "pending", failing: 0 } });
  await feed(h, codehost(48));
  expect(await rows(h, "select number from mod_ship.adoptions where number = 48")).toEqual([]);
  // The same person's ordinary PR is neither spared from the quiet watch, nor (where handoff is not "all") adopted.
  await h.facts({ published: false, checks: { state: "pending", failing: 0 } });
  await feed(h, event("pull_request.opened", { number: 46, head: "h1" }, { author: "mudit" }));
  expect(await rows(h, "select number, via from mod_ship.adoptions where number = 46")).toEqual([{ number: 46, via: "label" }]);
  expect(await rows(h, "select number from mod_ship.watched where number = 46")).toEqual([{ number: 46 }]);
});

test("the agents org is Ship's with no entry of its own, so a publication in a fresh app repository is adopted", async () => {
  h = await fresh();
  await h.facts({ published: true, checks: { state: "pending", failing: 0 } });
  // Nothing names the repository yet: Ship leaves its PR alone.
  await feed(h, event("pull_request.opened", { number: 90, head: "h1" }, { author: "mudit" }));
  expect(await rows(h, "select number from mod_ship.adoptions where number = 90")).toEqual([]);
  // The fleet's org is the github module's setting: its repositories are Ship's.
  await h.setting("github_fleet_org", "acme");
  await feed(h, event("pull_request.opened", { number: 91, head: "h1" }, { author: "mudit" }));
  expect(await rows(h, "select number, via from mod_ship.adoptions where number = 91")).toEqual([{ number: 91, via: "task" }]);
});

test("members' comments and code review's findings file one review fix per head, counted from the hand-off without ignored logins", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { ignore_authors: ["deploy-bot"] } } });
  await h.facts({ review: { passed: false, open_findings: 2 } });
  const out = await feed(h, event("pull_request.labeled", { number: 8, label: "ship", actor: "maya" }, { author: "zed" }));
  expect(tasks(out)).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#8:h1:g1:review`] })]);
  await taskEvent(h, "task.created", "t8a", [`ship:fix:${REPO}#8:h1:g1:review`]);
  // pr_state is asked for members' comments since the hand-off, leaving out the author and the repo's ignored logins.
  const asked = (await h.asked()).at(-1);
  expect(asked).toMatchObject({ repo: REPO, number: 8, comments: { since: expect.any(String), author: "zed", ignore: ["deploy-bot"] } });
  // The findings verdict at the same head files no second fix, and holds nobody: it waits for that fix.
  expect(await feed(h, event("pull_request_review.submitted", { number: 8 }))).toEqual([]);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("active");
  // The fix's push moves the head to h2, where a conflict comes first; its repair is taken and its task ends there.
  await h.facts({ head: "h2", dirty: true, member_comments: 1, review: { passed: true, open_findings: 0 } });
  const started = await taskEvent(h, "task.done", "t8a");
  expect(calls(started, "pr_apply_repair")).toEqual([]);
  h.checks.view = LEFTOVERS;
  const conflicts = tasks(await checkFinished(h));
  h.checks.view = RUNNING;
  expect(conflicts).toEqual([expect.objectContaining({ title: expect.stringContaining("fix conflicts") })]);
  await taskEvent(h, "task.created", "t8b", [String((await rows(h, "select marker from mod_ship.fixes where head = 'h2'"))[0]?.marker)]);
  // Then members' comments at the next head.
  await h.facts({ head: "h3", member_comments: 1 });
  expect(tasks(await taskEvent(h, "task.done", "t8b"))).toEqual([expect.objectContaining({ title: expect.stringContaining("fix review") })]);
});

test("one fix at a time per PR: a push while a fix task works files nothing and repairs nothing until that task ends", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 2 } });
  const first = await feed(h, event("pull_request.labeled", { number: 21, label: "ship", actor: "maya" }));
  expect(tasks(first)).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#21:h1:g1:review`] })]);
  await taskEvent(h, "task.created", "t21", [`ship:fix:${REPO}#21:h1:g1:review`]);
  // The task's own push (or anyone's) moves the head; code review's findings there and a conflict wait for it.
  await h.facts({ head: "h2", dirty: true, review: { passed: false, open_findings: 1 } });
  const meanwhile = await feed(h, event("pull_request.synchronize", { number: 21 }));
  expect(tasks(meanwhile)).toEqual([]);
  expect(h.checks.runs).toHaveLength(0);
  expect((await rows(h, "select state from mod_ship.adoptions where number = 21"))[0]?.state).toBe("active");
  // Its end rounds the PR again, at the head it left: what is still wanted goes out as the next task.
  await h.facts({ head: "h2", review: { passed: false, open_findings: 1 } });
  const next = await taskEvent(h, "task.done", "t21");
  expect(tasks(next)).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#21:h2:g1:review`] })]);
});

test("a fix at work holds the PR across a re-hand-off, and a reopened task holds it again", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 2 } });
  const first = await feed(h, event("pull_request.labeled", { number: 26, label: "ship", actor: "maya" }));
  const marker = `ship:fix:${REPO}#26:h1:g1:review`;
  expect(tasks(first)).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t26", [marker]);
  // A fresh /ship hand-off bumps the generation; the task filed under the old one is still at work.
  await h.facts({ head: "h2", review: { passed: false, open_findings: 2 } });
  const handoff = await feed(h, event("issue_comment.created", { number: 26, pr: true }, { author: "maya", text: "/ship" }));
  expect((await rows(h, "select generation from mod_ship.adoptions where number = 26"))[0]).toEqual({ generation: 2 });
  expect(tasks(handoff)).toEqual([]);
  expect(calls(handoff, "pr_merge")).toEqual([]);
  // Its end rounds at the new head; the review fix it left is asked there.
  const next = await taskEvent(h, "task.done", "t26");
  expect(tasks(next)).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#26:h2:g2:review`] })]);
  await taskEvent(h, "task.created", "t27", [`ship:fix:${REPO}#26:h2:g2:review`]);
  await h.facts({ head: "h2", review: { passed: false, open_findings: 2 } });
  expect(tasks(await taskEvent(h, "task.done", "t27"))).toEqual([]);
  // It pushed nothing: the same fix is asked again after a backoff (never held, never capped: findings are not).
  expect(await waitRow(h, 26)).toMatchObject({ state: "active", wait_code: "fix_backoff" });
  // Reopened (the kernel sends no body), the fix is at work again: a new head files no second task.
  await taskEventWith(h, "task.reopened", "t27", null);
  expect((await rows(h, "select run = 'ended' as ended from mod_ship.fixes where task = 't27'"))[0]).toEqual({ ended: false });
  expect((await rows(h, "select state from mod_ship.adoptions where number = 26"))[0]).toEqual({ state: "active" });
  await h.facts({ head: "h3", review: { passed: false, open_findings: 2 } });
  expect(tasks(await feed(h, event("pull_request.synchronize", { number: 26 })))).toEqual([]);
  expect(calls(await feed(h, event("check_run.completed", { head: "h3", prs: [26] })), "pr_merge")).toEqual([]);
});

test("a fix task filed under an earlier hand-off can still push while it is at work", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const first = await feed(h, event("pull_request.labeled", { number: 36, label: "ship", actor: "maya" }));
  const marker = `ship:fix:${REPO}#36:h1:g1:review`;
  expect(tasks(first)).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t36", [marker]);
  // A new hand-off bumps the generation; the earlier task is still working the same branch, so its push must land.
  await feed(h, event("issue_comment.created", { number: 36, pr: true }, { author: "maya", text: "/ship" }));
  expect((await rows(h, "select generation from mod_ship.adoptions where number = 36"))[0]).toEqual({ generation: 2 });
  expect(await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t36" })).toMatchObject({ ship: { filedOn: expect.arrayContaining(["t36"]), generation: 2 } });
});

test("a fix row whose task never linked is dropped, and the cap counters its filing spent come back", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // A CI fix (the caps count CI and conflict work, never findings).
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.labeled", { number: 34, label: "ship", actor: "maya" }));
  await pastGrace(h);
  expect(tasks(await feed(h, event("status", { head: "h1", prs: [34] })))).toHaveLength(1);
  expect((await rows(h, "select wakes, rounds from mod_ship.adoptions where number = 34"))[0]).toMatchObject({ wakes: 1, rounds: 1 });
  // The kernel refused the create: after the window the row goes, and nothing is left wanted on a later round.
  await h.db.owner.pool.query("update mod_ship.fixes set at = now() - interval '11 minutes' where number = 34");
  await h.facts({});
  await feed(h, event("status", { head: "h1", prs: [34] }));
  expect((await rows(h, "select count(*)::int as n from mod_ship.fixes where number = 34"))[0]).toEqual({ n: 0 });
  expect((await rows(h, "select wakes, rounds from mod_ship.adoptions where number = 34"))[0]).toMatchObject({ wakes: 0, rounds: 0 });
});

test("the cap counters a dropped row gives back are the ones its round decides with", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { wakes_per_head: 1 } } } });
  await h.facts({ review: { passed: false, open_findings: 1 } });
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 30, label: "ship", actor: "maya" })))).toHaveLength(1);
  // The kernel refused the create: past the window the row goes, and the same round retries instead of holding at its cap.
  await h.db.owner.pool.query("update mod_ship.fixes set at = now() - interval '11 minutes' where number = 30");
  await h.facts({ review: { passed: false, open_findings: 1 } });
  expect(tasks(await feed(h, event("status", { head: "h1", prs: [30] })))).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#30:h1:g1:review`] })]);
});

test("a reopened fix stays ended while a newer fix is at work", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 32, label: "ship", actor: "maya" })))).toHaveLength(1);
  await taskEvent(h, "task.created", "t32a", [`ship:fix:${REPO}#32:h1:g1:review`]);
  // Its end asks the next fix at the new head; that task is the one at work now.
  await h.facts({ head: "h2", review: { passed: false, open_findings: 1 } });
  expect(tasks(await taskEvent(h, "task.done", "t32a"))).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#32:h2:g1:review`] })]);
  await taskEvent(h, "task.created", "t32b", [`ship:fix:${REPO}#32:h2:g1:review`]);
  // Reopening the earlier task must not revive it beside the current one.
  expect(await taskEventWith(h, "task.reopened", "t32a", null)).toEqual([]);
  expect((await rows(h, "select run = 'ended' as ended from mod_ship.fixes where task = 't32a'"))[0]).toEqual({ ended: true });
  expect((await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t32a" })) as { ship: { filedOn: string[] } }).toMatchObject({ ship: { filedOn: ["t32b"] } });
});

test("a reopened fix stays ended while a newer fix is filed but not yet linked", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 37, label: "ship", actor: "maya" })))).toHaveLength(1);
  await taskEvent(h, "task.created", "t37a", [`ship:fix:${REPO}#37:h1:g1:review`]);
  // Its end files the next fix at a new head; that row is filed before its task is linked.
  await h.facts({ head: "h2", review: { passed: false, open_findings: 1 } });
  expect(tasks(await taskEvent(h, "task.done", "t37a"))).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#37:h2:g1:review`] })]);
  // Reopening the earlier task while the newer row has no task yet must not revive it.
  expect(await taskEventWith(h, "task.reopened", "t37a", null)).toEqual([]);
  expect((await rows(h, "select run = 'ended' as ended from mod_ship.fixes where task = 't37a'"))[0]).toEqual({ ended: true });
  // Linked, the newer task is the only one the gate admits.
  await taskEvent(h, "task.created", "t37b", [`ship:fix:${REPO}#37:h2:g1:review`]);
  expect(await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t37a" })).toMatchObject({ ship: { filedOn: ["t37b"] } });
});

test("a Dependabot bump row is filed, so its task keeps the PR busy after the task link arrives", async () => {
  h = await fresh();
  const repo = "acme/api";
  await h.setting("ship", { defaults: "cautious", repos: { [repo]: { dependabot: "all" } } });
  await h.facts({ author: "dependabot[bot]", head: "h1" });
  const opened = await feed(h, event("pull_request.opened", { number: 27, head: "h1" }, { author: "dependabot[bot]", bot: true }));
  const marker = `ship:dependabot:${repo}#27`;
  expect(tasks(opened)).toEqual([expect.objectContaining({ markers: expect.arrayContaining([marker]) })]);
  expect(await rows(h, "select marker from mod_ship.fixes where number = 27")).toEqual([{ marker }]);
  await taskEvent(h, "task.created", "t27", [marker]);
  // A red check at the next head does not file a fix while the bump task is still changing the branch.
  await h.facts({ author: "dependabot[bot]", head: "h2", checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.synchronize", { number: 27 }));
  await pastGrace(h);
  expect(tasks(await feed(h, event("check_run.completed", { head: "h2", prs: [27] })))).toEqual([]);
});

test("fix and Dependabot tasks go to the selected code agent, read each pass; the default is the Engineer", async () => {
  h = await fresh();
  const repo = "acme/api";
  await h.setting("ship", { defaults: "cautious", repos: { [repo]: { dependabot: "all" } } });
  await h.setting("code_agent", "coder");
  try {
    await h.facts({ author: "dependabot[bot]", head: "h1" });
    const bump = tasks(await feed(h, event("pull_request.opened", { number: 61, head: "h1" }, { author: "dependabot[bot]", bot: true })));
    expect(bump).toEqual([expect.objectContaining({ agent: "coder", body: expect.stringContaining("aidenhq ship checkout") })]);
    expect(bump[0]?.body).toContain("Do not open a new PR");
    await h.facts({ checks: { state: "red", failing: 2 } });
    await feed(h, event("pull_request.labeled", { number: 62, label: "ship", actor: "maya" }));
    await pastGrace(h);
    const fix = tasks(await feed(h, event("check_run.completed", { head: "h1", prs: [62] })));
    expect(fix).toEqual([expect.objectContaining({ agent: "coder", body: expect.stringContaining("aidenhq publish") })]);
  } finally {
    await h.setting("code_agent", "engineer");
  }
});

test("a fix row whose task is not linked yet still keeps the PR busy", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const first = await feed(h, event("pull_request.labeled", { number: 28, label: "ship", actor: "maya" }));
  expect(tasks(first)).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#28:h1:g1:review`] })]);
  // The author pushes before the task's create event arrives: the row has no task yet, and no second task is filed.
  await h.facts({ head: "h2", checks: { state: "red", failing: 1 } });
  expect(tasks(await feed(h, event("pull_request.synchronize", { number: 28 })))).toEqual([]);
});

test("a fix row whose task was never created stops holding the PR once the create window has passed", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, at, kinds) values ('ship:fix:acme/api#29:h1:g1:ci', 'acme/api', 29, 'h1', 1, now() - interval '11 minutes', '{ci}')");
  await h.facts({ head: "h2" });
  const out = await feed(h, event("pull_request.labeled", { number: 29, label: "ship", actor: "maya" }));
  expect(calls(out, "pr_merge")).toEqual([{ repo: REPO, number: 29, head: "h2", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  expect(await rows(h, "select marker from mod_ship.fixes where number = 29")).toEqual([]);
});

test("a conflict gets Ship's own repair with no agent, its merge commit through the gated write, and the new head merges", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ dirty: true });
  const first = await feed(h, event("pull_request.labeled", { number: 60, label: "ship", actor: "maya" }));
  expect(tasks(first)).toEqual([]);
  expect(h.checks.runs).toEqual([expect.objectContaining({ check: "ship-repair", repo: REPO, sha: "h1" })]);
  // Still running: nothing more, and no fix task for the Engineer.
  expect(tasks(await feed(h, event("status", { head: "h1", prs: [60] })))).toEqual([]);
  h.checks.view = { state: "exited", result: { result: JSON.stringify({ changed: 2, conflicts: 1 }) }, receipt: { check: "chk_1" } };
  h.checks.kept = { kept: JSON.stringify({ entries: [{ path: "gen/out.txt", mode: "100644", sha: "c".repeat(40), content: "Zm9v" }] }) };
  const applied = await checkFinished(h);
  expect(tasks(applied)).toEqual([]);
  expect(calls(applied, "pr_apply_repair")).toEqual([expect.objectContaining({ repo: REPO, number: 60, head: "h1", base: "b".repeat(40), entries: [expect.objectContaining({ path: "gen/out.txt" })] })]);
  // The merge commit is the new head: clean and green, it merges, and no agent ran at any point.
  await h.facts({ head: "h2" });
  expect(calls(await feed(h, event("pull_request.synchronize", { number: 60 })), "pr_merge")).toEqual([{ repo: REPO, number: 60, head: "h2", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  expect(await rows(h, "select 1 from mod_ship.fixes")).toEqual([]);
});

test("what the repair leaves goes to the Engineer in its words; a repair stuck for five minutes runs again from the tick", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { generated: { globs: ["gen/**"], ci: "regen.yml" } } } });
  await h.facts({ dirty: true });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 61, label: "ship", actor: "maya" })));
  expect(fix).toEqual([expect.objectContaining({ title: expect.stringContaining("fix conflicts"), body: expect.stringMatching(/left 1 conflict[\s\S]*regen\.yml/) })]);
  // Another PR whose repair never finishes: due again when its five minutes are up, the tick runs the repair again (no hold).
  await feed(h, event("pull_request.labeled", { number: 62, label: "ship", actor: "maya" }));
  const runs = h.checks.runs.length;
  expect((await rows(h, "select next_at > now() + interval '4 minutes' as later from mod_ship.due where number = 62"))[0]).toEqual({ later: true });
  await h.db.owner.pool.query("update mod_ship.repairs set started_at = now() - interval '6 minutes' where number = 62");
  await dueNow(h, 62);
  const again = await tick(h);
  expect(calls(again, "pr_note")).toEqual([]);
  expect(h.checks.runs).toHaveLength(runs + 1);
  expect(await waitRow(h, 62)).toMatchObject({ state: "active", wait_code: "repair" });
});

test("a repair that took the base side of files the repo's CI makes again waits for that workflow before its head merges", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { generated: { globs: ["gen/**"], ci: "regen.yml" } } } });
  await h.facts({ dirty: true });
  await feed(h, event("pull_request.labeled", { number: 63, label: "ship", actor: "maya" }));
  expect(h.checks.runs[0]?.spec).toMatchObject({ plan: expect.stringContaining("ci_regenerates") });
  h.checks.view = { state: "exited", result: { result: JSON.stringify({ changed: 1, conflicts: 1 }) }, receipt: { check: "chk_1" } };
  h.checks.kept = { kept: JSON.stringify({ entries: [{ path: "gen/out.txt", mode: "100644", sha: null }] }) };
  expect(calls(await checkFinished(h), "pr_apply_repair")).toEqual([expect.objectContaining({ ci_regenerates: true })]);
  await h.facts({ head: "h2", regenRun: "running" });
  expect(calls(await feed(h, event("pull_request.synchronize", { number: 63 })), "pr_merge")).toEqual([]);
  await h.facts({ head: "h2", regenRun: "done" });
  expect(calls(await feed(h, event("check_run.completed", { head: "h2", prs: [63] })), "pr_merge")).toHaveLength(1);
  // A repair commit GitHub refused owes no regeneration: the PR is held, and the next head is judged as usual.
  await h.facts({ head: "h3", dirty: true });
  await feed(h, event("pull_request.synchronize", { number: 63 }));
  h.checks.view = { state: "exited", result: { result: JSON.stringify({ changed: 1, conflicts: 1 }) }, receipt: { check: "chk_2" } };
  const ask = calls(await checkFinished(h), "pr_apply_repair");
  expect(ask).toHaveLength(1);
  const refused = await op(h, "subscriber:ship.on_ship", { events: [{ position: String(nextPos()), source: "ship", kind: "call.outcome", actor: { kind: "system" }, body: { position: "1", ref: `repair:${REPO}#63@h3`, connection: "github", tool: "pr_apply_repair", outcome: "failed", why: "the vendor refused the write: 422 Reference update failed" } }] }) as Out[];
  expect(calls(refused, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("GitHub refused ship's repair commit") })]);
  await h.facts({ head: "h4", regenRun: "none" });
  await feed(h, event("pull_request.synchronize", { number: 63 }));
  expect((await rows(h, "select regen from mod_ship.adoptions where number = 63"))[0]).toEqual({ regen: false });
});

test("a fix task that ended re-rounds its PR: nothing pushed asks it again after a backoff under its own marker, and a merge closes open fix tasks", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ dirty: true });
  await throughRepair(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }, { author: "zed" }));
  const marker = String((await rows(h, "select marker from mod_ship.fixes"))[0]?.marker);
  await taskEvent(h, "task.created", "t9", [marker]);
  // The fix ended with the PR still at its head and still conflicting: no hold, no person told; it is asked again after a backoff.
  const ended = await taskEvent(h, "task.done", "t9");
  expect(calls(ended, "pr_assign")).toEqual([]);
  expect(await waitRow(h, 9)).toMatchObject({ state: "active", wait_code: "fix_backoff" });
  await h.db.owner.pool.query("update mod_ship.fixes set ended_at = now() - interval '11 minutes' where number = 9");
  await dueNow(h, 9);
  const again = tasks(await tick(h));
  expect(again).toEqual([expect.objectContaining({ markers: [`${marker}:r2`], body: expect.stringContaining("ended with nothing pushed") })]);
  await taskEvent(h, "task.created", "t9b", [`${marker}:r2`]);
  await taskEvent(h, "task.done", "t9b");
  // A new head is a fresh start; a fix asked there is told when the PR merges.
  await h.facts({ head: "h2", dirty: true });
  expect(tasks(await throughRepair(h, event("pull_request.synchronize", { number: 9 })))).toHaveLength(1);
  const h2 = String((await rows(h, "select marker from mod_ship.fixes where head = 'h2'"))[0]?.marker);
  await taskEvent(h, "task.created", "t10", [h2]);
  // The merge ends the open fix in code (the kernel closes the task and stops its computer): no agent is woken to close it.
  const merged = await feed(h, event("codehost.pr_changed", { number: 9, change: "merged" }));
  expect(merged).toEqual([{ position: expect.any(String), kind: "close_marked", markers: [h2], body: expect.stringContaining("was merged") }]);
  expect(merged).not.toContainEqual(expect.objectContaining({ kind: "comment" }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("closed");
});

test("a fix task's run that starts after its PR closed ends it: by Ship's own record with no read, or by the code host's word when the close was not heard", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }));
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, task) values ('ship:fix:a', 'acme/api', 9, 'h1', 1, 't1'), ('ship:fix:b', 'acme/api', 9, 'h1', 1, 't2')");
  // The PR is open: the run goes on.
  expect(await taskEvent(h, "attempt.started", "t1")).toEqual([]);
  // The PR merged and the feed never said so: the start reads the code host and ends every open fix on it.
  await h.facts({ state: "merged" });
  expect(await taskEvent(h, "attempt.started", "t1")).toEqual([expect.objectContaining({ kind: "close_marked", markers: ["ship:fix:a", "ship:fix:b"], body: expect.stringContaining("was merged") })]);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("closed");
  // A task still open on a PR Ship has closed ends on its next start, whatever the code host would say.
  await h.facts({ state: "open" });
  expect(await taskEvent(h, "attempt.started", "t2")).toEqual([expect.objectContaining({ kind: "close_marked", markers: ["ship:fix:b"] })]);
  // A task that is no fix of Ship's is not Ship's to end.
  expect(await taskEvent(h, "attempt.started", "t-other")).toEqual([]);
});

test("a fleet PR's hold comments on its own task, and a cap hold clears at a new head", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { wakes_per_head: 0 } } } });
  await h.facts({ task: "t1", dirty: true });
  const out = await throughRepair(h, event("pull_request.opened", { number: 11, head: "h1" }, { author: "aidenhq" }));
  expect(out).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "comment", task: "t1", body: expect.stringContaining("A person lifts it") }), expect.objectContaining({ tool: "pr_note" })]));
  expect(calls(out, "pr_assign")).toEqual([]);
  // Held, the opener may push to resume it; once Ship has filed a fix, only the fix tasks Ship files may push.
  const pushes = () => op(h as ShipWorld, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1" });
  expect(await pushes()).toMatchObject({ ship: { filedOn: ["t1"] } });
  await h.setting("ship", ship);
  await h.facts({ task: "t1", head: "h2", dirty: true });
  expect(tasks(await throughRepair(h, event("pull_request.synchronize", { number: 11 })))).toHaveLength(1);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("active");
  // Until the filed task's `task.created` arrives the opener still pushes; once it does, only that task does.
  expect(await pushes()).toMatchObject({ ship: { filedOn: ["t1"] } });
  const marker = String((await rows(h, "select marker from mod_ship.fixes where number = 11"))[0]?.marker);
  await taskEvent(h, "task.created", "fix11", [marker]);
  expect(await pushes()).toMatchObject({ ship: { filedOn: ["fix11"] } });
  // The PR ending ends its fix in code and tells the opener's task, once.
  const ended = await feed(h, event("codehost.pr_changed", { number: 11, change: "merged" }));
  expect(ended).toContainEqual(expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("was merged") }));
  expect(ended.filter((x) => x.kind === "comment")).toEqual([expect.objectContaining({ task: "t1", body: expect.stringContaining("was merged") })]);
});

test("a fix row with no task never takes the opener's push, and a close without a merge does not tell it to close", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  await feed(h, event("pull_request.opened", { number: 14, head: "h1" }, { author: "aidenhq" }));
  // A CI round row with no task: no task could push under it.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, kinds) values ('ship:fix:acme/api#14:imported-1:g1:ci', 'acme/api', 14, 'imported-1', 1, '{ci}')");
  const pushes = await op(h as ShipWorld, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1" });
  expect(pushes).toMatchObject({ ship: { filedOn: ["t1"] } });
  // The PR closed without merging: its fix ends in code, and the opener's change has not landed, so it is not told to close.
  const ended = await feed(h, event("codehost.pr_changed", { number: 14, change: "closed" }));
  expect(ended).toContainEqual(expect.objectContaining({ kind: "close_marked", markers: ["ship:fix:acme/api#14:imported-1:g1:ci"] }));
  expect(ended.filter((x) => x.kind === "comment")).toEqual([expect.objectContaining({ task: "t1", body: expect.stringContaining("has not landed") })]);
  expect(ended.some((x) => String(x.body).includes("Close this task"))).toBe(false);
});

test("codehost:facts links a filed fix from the task's own marker before its task.created event", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  await feed(h, event("pull_request.opened", { number: 16, head: "h1" }, { author: "aidenhq" }));
  // Filed with no task: the task's `task.created` event has not linked the row yet.
  const marker = `ship:fix:${REPO}#16:h1:g1:review`;
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation) values ($1, 'acme/api', 16, 'h1', 1)", [marker]);
  const pushes = await op(h as ShipWorld, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "fix16", markers: [marker] });
  expect(pushes).toMatchObject({ ship: { filedOn: ["fix16"] } });
  expect(await rows(h, `select task from mod_ship.fixes where marker = '${marker}'`)).toEqual([{ task: "fix16" }]);
  // A task Ship did not file for this PR is not filed on by the row's marker.
  expect(await op(h as ShipWorld, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "other" })).toMatchObject({ ship: { filedOn: ["fix16"] } });
});

test("a blocker outside the repo's fixes is a repair hold that admits the opener and clears itself", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { fix: ["conflicts"] } } });
  // A red check is outside this repo's fixes: Ship adopts the PR and holds it for the opener to repair.
  await h.facts({ task: "t1", checks: { state: "red", failing: 1 } });
  const opened = await feed(h, event("pull_request.opened", { number: 15, head: "h1" }, { author: "aidenhq" }));
  expect(opened).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "comment", task: "t1", body: expect.stringContaining("fixes don't cover") })]));
  expect(await waitRow(h, 15)).toMatchObject({ state: "active", wait_code: "red_uncovered" });
  // No fix of Ship's is at work, so the opener pushes (no hold: the push gate reads the one decision). Once Ship files one, only it does.
  const pushes = () => op(h as ShipWorld, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1" });
  expect(await pushes()).toMatchObject({ ship: { filedOn: ["t1"] } });
  expect(await pushes()).not.toMatchObject({ ship: { hold: expect.anything() } });
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, task, kinds) values ('ship:fix:acme/api#15:h1:g1:review', 'acme/api', 15, 'h1', 1, 'fix15', '{review}')");
  expect(await pushes()).toMatchObject({ ship: { filedOn: ["fix15"] } });
  // A filed fix that is still at work keeps the PR waiting even once the blocker clears: end it, as a re-run that went
  // green leaves nothing for it to push.
  await h.db.owner.pool.query("update mod_ship.fixes set run = 'ended' where number = 15");
  // The red check is re-run green at the same head, and no PR event comes: the feed's snapshot shows the checks changed, and Ship merges.
  await h.facts({ task: "t1", checks: { state: "green", failing: 0 } });
  expect(calls(await snapshot(h, [entry(15, "h1", { checks: { state: "success", failed: [] } })]), "pr_merge")).toHaveLength(1);
  expect(await waitRow(h, 15)).toMatchObject({ state: "active", wait_code: null });
  // A fix task that ended no longer takes the opener's push: only an open one does.
  expect(await pushes()).toMatchObject({ ship: { filedOn: ["t1"] } });
});

test("a wait for a person survives a draft round trip: it is derived again from the PR, not kept", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { fix: ["conflicts"] } } });
  await h.facts({ task: "t1", checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.opened", { number: 16, head: "h1" }, { author: "aidenhq" }));
  expect(await waitRow(h, 16)).toMatchObject({ state: "active", wait_code: "red_uncovered" });
  // A draft and back moves the adoption through stopped and active without clearing its repair reason; the blocker is still there.
  await h.facts({ task: "t1", draft: true, checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.converted_to_draft", { number: 16 }));
  await h.facts({ task: "t1", draft: false, checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.ready_for_review", { number: 16 }));
  // The round reads the still-blocked PR and says the same wait again.
  expect(await waitRow(h, 16)).toMatchObject({ state: "active", wait_code: "red_uncovered" });
});

test("a red check that is only the title fixes the title in code, not with a code fix", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "red", failing: 1 }, failingNames: ["title"], title: "Fix the login page" });
  const out = await feed(h, event("pull_request.labeled", { number: 13, label: "ship", actor: "maya" }));
  // Bound to the title it was made from, so a person's edit since is never overwritten.
  expect(calls(out, "pr_update")).toEqual([{ repo: REPO, number: 13, title: "fix: the login page", if_title: "Fix the login page" }]);
  expect(tasks(out)).toEqual([]);
  expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [13] })), "pr_update")).toEqual([]);
  // An edit that did not land (the title is still wrong ten minutes on) is asked again.
  await h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '11 minutes' where kind = 'title'");
  expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [13] })), "pr_update")).toHaveLength(1);
});

test("a fork PR is adopted only where its author lets maintainers push; a new outside commit, a fix or an update there is a person's", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ fork: true, canModify: false, checks: { state: "pending", failing: 0 } });
  const refused = await feed(h, event("pull_request.labeled", { number: 20, label: "ship", actor: "maya", fork: true }));
  expect(calls(refused, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("Allow edits by maintainers") })]);
  expect(await rows(h, "select 1 from mod_ship.adoptions")).toEqual([]);
  await h.facts({ fork: true, canModify: true, checks: { state: "pending", failing: 0 } });
  await feed(h, event("pull_request.labeled", { number: 21, label: "ship", actor: "maya", fork: true }));
  // Code review reviews the fork first (see the fork review test); its ask has landed from here on.
  await said(h, `fork_review:${REPO}#21@h1`, "code_review_run", "delivered");
  // The push gate learns where the head lives and that maintainers may push there.
  expect(await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1" })).toMatchObject({ ship: { headRepo: "zed/api", canModify: true } });
  await h.facts({ fork: true, canModify: true, head: "h2", checks: { state: "pending", failing: 0 } });
  await feed(h, event("pull_request.synchronize", { number: 21 }));
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "fork_handoff" });
  // The push gate refuses every push while it needs that fresh hand-off.
  expect(await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1" })).toMatchObject({ ship: { hold: { kind: "fork" } } });
  // A fresh hand-off takes it at its head again; a fix or a branch update it needs is never pushed to the fork, so that holds.
  await h.facts({ fork: true, canModify: true, head: "h2", dirty: true });
  const again = await feed(h, event("issue_comment.created", { number: 21, pr: true, fork: true }, { author: "maya", text: "/ship" }));
  expect(tasks(again)).toEqual([]);
  // The new head is reviewed too, before anything else is done with it.
  await said(h, `fork_review:${REPO}#21@h2`, "code_review_run", "delivered");
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "fork_fix", wait_why: expect.stringContaining("can't push fixes to a fork") });
  await h.facts({ fork: true, canModify: true, head: "h2", behind: true, review: { passed: false, open_findings: 0 } });
  const behind = await feed(h, event("issue_comment.created", { number: 21, pr: true, fork: true }, { author: "maya", text: "/ship" }));
  expect(calls(behind, "pr_update_branch")).toEqual([]);
  expect(String((await waitRow(h))?.wait_why)).toContain("doesn't push to a fork");
});

test("a new fork commit while a merge-verdict hold is on still needs a fresh hand-off", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // A fork PR held on the code host's failing verdict: the hold is a stall, but a new head from the fork is the author's.
  await h.facts({ fork: true, canModify: true, mergeFail: "GitHub won't merge it (blocked by a branch rule)" });
  await feed(h, event("pull_request.labeled", { number: 25, label: "ship", actor: "maya", fork: true }));
  await said(h, `fork_review:${REPO}#25@h1`, "code_review_run", "delivered");
  expect(await waitRow(h, 25)).toMatchObject({ state: "active", wait_code: "verdict_fail", wait_why: expect.stringContaining("code host won't merge it") });
  // The author pushes a new head with no hand-off: the stall resume must not take it, and no review or merge is started.
  await h.facts({ fork: true, canModify: true, head: "h2", mergeFail: "GitHub won't merge it (blocked by a branch rule)" });
  const moved = await feed(h, event("pull_request.synchronize", { number: 25, fork: true }));
  expect(calls(moved, "code_review_run")).toEqual([]);
  expect(calls(moved, "pr_merge")).toEqual([]);
  expect(await waitRow(h, 25)).toMatchObject({ state: "active", wait_code: "fork_handoff", wait_why: expect.stringContaining("needs a new hand-off") });
});

test("a fork PR is reviewed by code review before Ship does anything else with it: asked again if it did not land, then it goes on", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // A fork that is green, reviewed and ready: the one thing Ship does at hand-off is ask code review for its one-off review.
  await h.facts({ fork: true, canModify: true });
  // Code review has begun no run yet: the round reads its runs, and only a run begun at the head lands the review.
  const runs = (r: string) => h.db.owner.pool.query(`update "mod_code_review".answers set f = $1`, [r]);
  await runs('{"runs":[]}');
  const ref = `fork_review:${REPO}#22@h1`;
  const first = await feed(h, event("pull_request.labeled", { number: 22, label: "ship", actor: "maya", fork: true }));
  expect(first.filter((e) => e.kind === "call" && e.tool !== "pr_note")).toEqual([expect.objectContaining({ position: expect.any(String), connection: "code_review", tool: "code_review_run", args: { pr_url: `https://github.com/${REPO}/pull/22`, head: "h1" }, ref })]);
  // Nothing more while the ask is out (a later event in its ten minutes asks nothing and merges nothing).
  expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [22] })), "pr_merge")).toEqual([]);
  expect((await feed(h, event("check_run.completed", { head: "h1", prs: [22] }))).filter((e) => e.kind === "call" && e.tool !== "pr_note")).toEqual([]);
  // A call that was refused or failed did not land: the ask is made again after its ten minutes, with the merge still waiting.
  expect(await said(h, ref, "code_review_run", "failed", "the review could not start")).toEqual([]);
  expect(await rows(h, "select kind, tries, landed from mod_ship.asks")).toEqual([{ kind: "fork_review", tries: 1, landed: false }]);
  await h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '11 minutes' where kind = 'fork_review'");
  const second = await feed(h, event("check_run.completed", { head: "h1", prs: [22] }));
  expect(calls(second, "code_review_run")).toHaveLength(1);
  expect(calls(second, "pr_merge")).toEqual([]);
  expect(await rows(h, "select kind, tries, landed from mod_ship.asks")).toEqual([{ kind: "fork_review", tries: 2, landed: false }]);
  // A delivered call whose runs none could start is no review: not landed, asked again.
  await h.db.owner.pool.query(`update "mod_code_review".answers set f = '{"runs":[{"head":"h1","status":"failed"}]}'`);
  expect(await said(h, ref, "code_review_run", "delivered")).toEqual([]);
  expect(await rows(h, "select kind, landed from mod_ship.asks")).toEqual([{ kind: "fork_review", landed: false }]);
  await h.db.owner.pool.query(`update "mod_code_review".answers set f = '{"runs":[{"head":"h1","status":"running"}]}'`);
  // Once the ask delivered, the PR is rounded at once and goes on as any other: the merge, asked at its head.
  const landed = await said(h, ref, "code_review_run", "delivered");
  expect(landed).toEqual(expect.arrayContaining([merge(22, "h1")]));
  expect(await rows(h, "select kind, landed from mod_ship.asks where kind = 'fork_review'")).toEqual([{ kind: "fork_review", landed: true }]);
  // A same-repository PR is never sent to code review this way, and a fork's review that never lands is asked again with a wait
  // that doubles, never held (it is reported stuck past its bound instead).
  await h.facts({ fork: false, canModify: true });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 23, label: "ship", actor: "maya" })), "code_review_run")).toEqual([]);
  await h.facts({ fork: true, canModify: true });
  await runs('{"runs":[]}');
  await feed(h, event("pull_request.labeled", { number: 24, label: "ship", actor: "maya", fork: true }));
  for (const [tries, ago] of [[2, 11], [3, 21], [4, 41]] as const) {
    await h.db.owner.pool.query(`update mod_ship.asks set at = now() - interval '${ago - 2} minutes' where number = 24`);
    expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [24] })), "code_review_run")).toEqual([]);
    await h.db.owner.pool.query(`update mod_ship.asks set at = now() - interval '${ago} minutes' where number = 24`);
    expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [24] })), "code_review_run")).toHaveLength(1);
    expect((await rows(h, "select tries from mod_ship.asks where number = 24"))[0]).toEqual({ tries });
  }
  expect(await waitRow(h, 24)).toMatchObject({ state: "active", wait_code: "fork_review" });
  // A member's fresh hand-off (the cause fixed) gives the review its asks again.
  await feed(h, event("issue_comment.created", { number: 24, pr: true, fork: true }, { author: "maya", text: "/ship" }));
  expect(await rows(h, "select tries, landed from mod_ship.asks where number = 24")).toEqual([{ tries: 1, landed: false }]);
});

test("a head made by a conflict fix waits for the repo's regenerating workflow, and holds when it never runs", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { generated: { globs: ["gen/**"], ci: "regen.yml" } } } });
  await h.facts({ dirty: true });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 50, label: "ship", actor: "maya" })));
  expect(String(fix[0]?.body)).toContain("regen.yml");
  await taskEvent(h, "task.created", "t50", [`ship:fix:${REPO}#50:h1:g1:conflicts`]);
  // The fix's head is red while the workflow hasn't run: no re-run, no fix, it waits.
  await h.facts({ head: "h2", checks: { state: "red", failing: 1 }, regenRun: "running" });
  await taskEvent(h, "task.done", "t50");
  expect(without(await feed(h, event("pull_request.synchronize", { number: 50 })), "pr_note")).toEqual([]);
  // Done: the head is judged as usual (its red is re-run once).
  await h.facts({ head: "h2", checks: { state: "red", failing: 1 }, regenRun: "done" });
  expect(calls(await feed(h, event("check_run.completed", { head: "h2", prs: [50] })), "pr_rerun")).toHaveLength(1);
  // Another conflict fix whose workflow never runs within 30 minutes holds the PR.
  await h.facts({ head: "h3", dirty: true, regenRun: "none" });
  const conflict3 = tasks(await throughRepair(h, event("pull_request.synchronize", { number: 50 })));
  await taskEvent(h, "task.created", "t50b", [`ship:fix:${REPO}#50:h3:g1:conflicts`]);
  await h.facts({ head: "h4", regenRun: "none" });
  await taskEvent(h, "task.done", "t50b");
  await feed(h, event("pull_request.synchronize", { number: 50 }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("active");
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '31 minutes'");
  await feed(h, event("status", { head: "h4", prs: [50] }));
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "regen_late", wait_why: expect.stringContaining("regen.yml") });
  // A regeneration that ran and failed is never read as done.
  await h.facts({ head: "h4", dirty: true, regenRun: "none" });
  await throughRepair(h, event("issue_comment.created", { number: 50, pr: true }, { author: "maya", text: "/ship" }));
  await h.facts({ head: "h5", regenRun: "failed" });
  await feed(h, event("pull_request.synchronize", { number: 50 }));
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "regen_failed", wait_why: expect.stringContaining("failed to regenerate") });
});

test("ship:stop pauses it, an assignee changes nothing, and a non-member's /ship adopts nothing", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // S46: an outsider's `ship` label and a non-member's `/ship` adopt nothing.
  expect(await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "rando" }), event("issue_comment.created", { number: 9, pr: true }, { author: "rando", text: "/ship" }))).toEqual([]);
  expect(await rows(h, "select 1 from mod_ship.adoptions")).toEqual([]);
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }));
  // S20: assigning someone leaves it active.
  await feed(h, event("pull_request.assigned", { number: 9, assignee: "ann" }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("active");
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship:stop", actor: "maya" }));
  await h.facts({ head: "h5", labels: ["ship:stop"] });
  expect(without(await feed(h, event("check_run.completed", { head: "h5", prs: [9] })), "pr_note")).toEqual([]);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("stopped");
  await h.facts({ head: "h5", labels: [] });
  expect(without(await feed(h, event("pull_request.unlabeled", { number: 9, label: "ship:stop" })), "pr_note")).toEqual([merge(9, "h5")]);
  // The kill switch stops everything.
  await h.setting("ship_paused", true);
  await h.facts({ head: "h7" });
  expect(await feed(h, event("check_run.completed", { head: "h7", prs: [9] }))).toEqual([]);
});

test("a repo with a custom stop label: it stops Ship besides ship:stop, and the note and the merge name it", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { stop_label: "halt" } } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const handed = await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }));
  expect(calls(handed, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("Add the `halt` label to stop it") })]);
  await feed(h, event("pull_request.labeled", { number: 9, label: "halt", actor: "maya" }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("stopped");
  await feed(h, event("pull_request.unlabeled", { number: 9, label: "halt" }));
  // A task's hold (`pr_hold` puts `ship:stop` on) stops Ship on such a repo too.
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship:stop", actor: "maya" }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("stopped");
  await feed(h, event("pull_request.unlabeled", { number: 9, label: "ship:stop" }));
  await h.facts({ head: "h5" });
  expect(calls(await feed(h, event("check_run.completed", { head: "h5", prs: [9] })), "pr_merge")).toEqual([expect.objectContaining({ stop_label: "halt" })]);
});

test("a PR resumed from the stop label stops saying Ship is paused at its next round", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // Red checks, so the hand-off posts a line of its own rather than the merge's.
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }));
  expect(String((await rows(h, "select said from mod_ship.adoptions"))[0]?.said)).not.toContain("paused");
  await h.facts({ labels: ["ship:stop"], checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship:stop", actor: "maya" }));
  expect(String((await rows(h, "select said from mod_ship.adoptions"))[0]?.said)).toContain("paused on this pull request");
  // The label is taken off and a fix round follows: the paused note is replaced, not left standing.
  await h.facts({ labels: [], checks: { state: "red", failing: 1 } });
  const resumed = await feed(h, event("pull_request.unlabeled", { number: 9, label: "ship:stop" }));
  expect(calls(resumed, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("taking this pull request to merge") })]);
  // The fix itself has no line of its own: the note it left stands, so nothing is posted twice.
  await h.facts({ head: "h5", labels: [], checks: { state: "red", failing: 1 } });
  await feed(h, event("check_run.completed", { head: "h5", prs: [9] }));
  await pastGrace(h);
  expect(calls(await feed(h, event("check_run.completed", { head: "h5", prs: [9] })), "pr_note")).toEqual([]);
});

test("a snapshot and the tick round the PRs waiting on time: an unanswered merge is asked again with a wait that doubles, never held", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  expect(await feed(h, event("pull_request.opened", { number: 22, head: "h1" }, { author: "aidenhq" }))).toEqual([merge(22, "h1")]);
  // The first snapshot Ship sees rounds the PR; the merge in flight is not asked again.
  expect(await snapshot(h, [entry(22, "h1")])).toEqual([]);
  expect(calls(await tick(h), "pr_merge")).toEqual([]);
  // Its deadline is the merge's wait: due then with no event of its own.
  await h.db.owner.pool.query("update mod_ship.adoptions set merge_asked_at = now() - interval '11 minutes'");
  await h.db.owner.pool.query("update mod_ship.due set next_at = now()");
  expect(calls(await tick(h), "pr_merge")).toEqual([{ repo: REPO, number: 22, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  // The second ask waits twice as long; then it is asked again, and so on (a merge that never lands is reported stuck, not held).
  await h.db.owner.pool.query("update mod_ship.adoptions set merge_asked_at = now() - interval '11 minutes'");
  await h.db.owner.pool.query("update mod_ship.due set next_at = now()");
  expect(calls(await tick(h), "pr_merge")).toEqual([]);
  await h.db.owner.pool.query("update mod_ship.adoptions set merge_asked_at = now() - interval '21 minutes'");
  await h.db.owner.pool.query("update mod_ship.due set next_at = now()");
  const third = await tick(h);
  expect(calls(third, "pr_merge")).toHaveLength(1);
  expect(third.filter((e) => e.kind === "comment")).toEqual([]);
  expect(await waitRow(h)).toMatchObject({ state: "active" });
});

test("the feed's snapshot makes a PR Ship holds due only when it drifted; a replay or the same state reads nothing; a PR gone from it is read and closed", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  await feed(h, event("pull_request.opened", { number: 23, head: "h1" }, { author: "aidenhq" }));
  const reads = async () => (await h!.asked()).length;
  const next = async () => (await rows(h!, "select next_at from mod_ship.due where number = 23"))[0]?.next_at;
  // The first snapshot is news: the PR is read again (still waiting on its checks).
  let n = await reads();
  await snapshot(h, [entry(23, "h1")]);
  expect(await reads()).toBeGreaterThan(n);
  // The same state again (a heartbeat), and an older snapshot (a replay) showing a new head: nothing is read.
  n = await reads();
  const at = await next();
  await snapshot(h, [entry(23, "h1")], { reason: "heartbeat" });
  await snapshot(h, [entry(23, "h9")], { position: 1 });
  expect(await reads()).toBe(n);
  expect(await next()).toEqual(at);
  // After the feed lost events the same state is read again anyway (it may have gone and come back in the gap).
  await snapshot(h, [entry(23, "h1")], { reason: "loss" });
  expect(await reads()).toBeGreaterThan(n);
  // The default branch moved: a PR on it is read again.
  n = await reads();
  await snapshot(h, [entry(23, "h1")], { tip: "b2" });
  expect(await reads()).toBeGreaterThan(n);
  // Its checks finished with no event of theirs reaching Ship: read, and merged.
  await h.facts({ task: "t1" });
  expect(calls(await snapshot(h, [entry(23, "h1", { checks: { state: "success", failed: [] } })], { tip: "b2" }), "pr_merge")).toEqual([{ repo: REPO, number: 23, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  // Gone from the snapshot (merged, its own events never seen): read, and closed.
  await h.facts({ task: "t1", state: "merged" });
  await snapshot(h, [], { tip: "b2" });
  expect(await waitRow(h, 23)).toMatchObject({ state: "closed" });
});

// Live 12-10: code review's verdict landed and Ship merged 31 minutes later, on its recheck. The verdict is the
// `aidenhq/review` commit status: its edge, or the feed's snapshot when the edge is missed, rounds the PR at once.
test("code review's verdict landing merges the PR in one pass: by its status event, or by the snapshot when that event is missed", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  for (const [n, how] of [[44, "edge"], [45, "snapshot"]] as const) {
    await h.facts({ task: `t${n}`, review: { passed: false, open_findings: 0 } });
    expect(calls(await feed(h, event("pull_request.opened", { number: n, head: "h1" }, { author: "aidenhq" })), "pr_merge")).toEqual([]);
    expect(await waitRow(h, n)).toMatchObject({ wait_code: "verdict_wait" });
    if (how === "snapshot") await snapshot(h, [entry(n, "h1", { checks: { state: "success", failed: [] }, statuses: { "aidenhq/review": "pending" } })]);
    // Its backstop is a read within two minutes; the verdict's own event comes first.
    expect(await dueIn(h, n)).toBeLessThanOrEqual(125);
    await h.facts({ task: `t${n}` });
    const landed = how === "edge"
      ? await feed(h, event("status", { head: "h1", prs: [n], context: "aidenhq/review", state: "success" }))
      : await snapshot(h, [entry(n, "h1", { checks: { state: "success", failed: [] }, statuses: { "aidenhq/review": "success" } })]);
    expect(calls(landed, "pr_merge")).toEqual([{ repo: REPO, number: n, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  }
});

// Live 12-10: ready but for one check still running, Ship waited, and nothing rounded it again when the check finished.
test("a PR waiting on a running check merges in one pass once it completes: by its event, else by its two-minute re-read", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t46", checks: { state: "pending", failing: 0 } });
  expect(calls(await feed(h, event("pull_request.opened", { number: 46, head: "h1" }, { author: "aidenhq" })), "pr_merge")).toEqual([]);
  expect(await waitRow(h, 46)).toMatchObject({ wait_code: "checks_running" });
  expect(await dueIn(h, 46)).toBeLessThanOrEqual(125);
  await h.facts({ task: "t46" });
  expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [46], name: "lint", conclusion: "success" })), "pr_merge")).toEqual([{ repo: REPO, number: 46, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  // No event at all: its re-read comes due and merges.
  await h.facts({ task: "t47", checks: { state: "pending", failing: 0 } });
  await feed(h, event("pull_request.opened", { number: 47, head: "h1" }, { author: "aidenhq" }));
  await h.facts({ task: "t47" });
  await dueNow(h, 47);
  expect(calls(await tick(h), "pr_merge")).toEqual([{ repo: REPO, number: 47, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
});

