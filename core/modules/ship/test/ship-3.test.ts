import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest, z } from "@aidenhq/core-sdk";
import { effective } from "../src/settings.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";
import { nextPos, REPO, type Out, event, op, feedRaw, delivered, feed, taskEvent, taskEventWith, tick, throughRepair, rows, waitRow, dueNow, ship, calls, tasks, without, merge, said, outcome, approval, dueIn, pastGrace } from "./ship-helpers.ts";

// Ship's journeys, part 3 of 3 (one file runs its journeys one at a time, so the parts run side by side). One world for the file, with the approval-carry stand-in installed (a journey that never touches it is unaffected), reset before each
// journey; journeys use their own PR numbers. The one journey that needs the module absent boots its own world, last.
const fresh = sharedWorld<ShipWorld, [bare?: "bare"]>((bare?: "bare") => shipWorld({ carry: !bare }), resetShipWorld, { key: (bare?: "bare") => bare ?? "" });
let h: ShipWorld;

test("a status note counts as said only once its post is delivered: a failed post is sent again, one in flight is not sent twice", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const handed = await feedRaw(h, event("pull_request.labeled", { number: 90, label: "ship", actor: "maya" }));
  const ref = String(handed.find((e) => e.tool === "pr_note")?.ref);
  expect(ref).toMatch(/^note:acme\/api#90@[0-9a-f]{16}$/);
  // Not delivered yet: the same status is not sent twice, and nothing is recorded as said.
  expect(calls(await feedRaw(h, event("status", { head: "h1", prs: [90] })), "pr_note")).toEqual([]);
  expect(await rows(h, "select said, saying from mod_ship.adoptions")).toEqual([{ said: null, saying: expect.stringContaining("taking this pull request") }]);
  // The post failed: nothing is said, the same status waits out NOTE_WAIT, and then the next round sends it again.
  await said(h, ref, "pr_note", "failed", "the vendor refused the write: 502");
  expect(await rows(h, "select said, saying from mod_ship.adoptions")).toEqual([{ said: null, saying: expect.stringContaining("taking this pull request") }]);
  expect(calls(await feedRaw(h, event("status", { head: "h1", prs: [90] })), "pr_note")).toEqual([]);
  await rows(h, "update mod_ship.adoptions set saying_at = now() - interval '11 minutes' returning 1");
  const retried = await feedRaw(h, event("status", { head: "h1", prs: [90] }));
  expect(calls(retried, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("taking this pull request") })]);
  // Delivered: said, and never sent again.
  await delivered(h, retried);
  expect(await rows(h, "select said, saying from mod_ship.adoptions")).toEqual([{ said: expect.stringContaining("taking this pull request"), saying: null }]);
  expect(calls(await feedRaw(h, event("status", { head: "h1", prs: [90] })), "pr_note")).toEqual([]);
  // A word about an older note changes nothing.
  await said(h, ref, "pr_note", "failed", "late");
  expect((await rows(h, "select said from mod_ship.adoptions"))[0]?.said).toEqual(expect.stringContaining("taking this pull request"));
});

test("a status note that failed is not posted again every round: it waits out the note window, then is asked once more", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const handed = await feedRaw(h, event("pull_request.labeled", { number: 91, label: "ship", actor: "maya" }));
  await said(h, String(handed.find((e) => e.tool === "pr_note")?.ref), "pr_note", "failed", 'the vendor refused the write: 403 {"message":"Resource not accessible by integration"}');
  for (let i = 0; i < 3; i++) expect(calls(await feedRaw(h, event("status", { head: "h1", prs: [91] })), "pr_note")).toEqual([]);
  await rows(h, "update mod_ship.adoptions set saying_at = now() - interval '11 minutes' returning 1");
  expect(calls(await feedRaw(h, event("status", { head: "h1", prs: [91] })), "pr_note").length).toBe(1);
});

test("a hold's status note whose post failed is sent again while the PR is still held, and never once it is delivered", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // The code host refuses the merge for a reason only a person clears: held, said on the PR (quietly: the task is not woken).
  await h.facts({ task: "t1", mergeFail: "Required status check is expected" });
  const held = await feedRaw(h, event("pull_request.opened", { number: 26, head: "h1" }, { author: "aidenhq" }));
  const ref = String(held.find((e) => e.tool === "pr_note")?.ref);
  await said(h, ref, "pr_note", "failed", "the vendor refused the write: 502");
  await rows(h, "update mod_ship.adoptions set saying_at = now() - interval '11 minutes' returning 1");
  const again = await feedRaw(h, event("status", { head: "h1", prs: [26] }));
  expect(calls(again, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("the code host won't merge it: Required status check is expected") })]);
  // The assignment and the task comment a hold makes are not repeated with it.
  expect(again.filter((e) => e.kind !== "call" || e.tool === "pr_assign")).toEqual([]);
  await delivered(h, again);
  expect(calls(await feedRaw(h, event("status", { head: "h1", prs: [26] })), "pr_note")).toEqual([]);
});

test("a PR the branch rules need a review on is approved by the App where the tier's approve is on, once per head, and never merged before", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // Trivial is `on` under cautious: the approval is asked, once; the merge waits for the next round at the approved head.
  await h.facts({ needsApproval: true, tier: "trivial" });
  const first = await feed(h, event("pull_request.labeled", { number: 40, label: "ship", actor: "maya" }));
  expect(without(first, "pr_note")).toEqual([approval(40, "h1")]);
  expect(calls(first, "pr_merge")).toEqual([]);
  expect(await feed(h, event("status", { head: "h1", prs: [40] }))).toEqual([]);
  // The review landed: GitHub's rules pass, and the merge is asked.
  await h.facts({ tier: "trivial" });
  expect(without(await feed(h, event("status", { head: "h1", prs: [40] })), "pr_note")).toEqual([merge(40, "h1")]);
  // A new head needs its own approval.
  await h.facts({ needsApproval: true, tier: "trivial", head: "h2" });
  expect(without(await feed(h, event("check_run.completed", { head: "h2", prs: [40] })), "pr_note")).toEqual([approval(40, "h2")]);
});

test("a PR only a person can approve gets one review request at its head and nothing more", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "standard" });
  // A person's approval is all that is left: Ship asks GitHub for a relevant review itself, once at the head, and contacts nobody else.
  expect(without(await feed(h, event("pull_request.labeled", { number: 41, label: "ship", actor: "maya" })), "pr_note")).toEqual([expect.objectContaining({ tool: "pr_request_review", args: { repo: REPO, number: 41, head: "h1" }, ref: `review:${REPO}#41@h1` })]);
  await h.facts({ needsApproval: true, tier: "sensitive" });
  expect(without(await feed(h, event("status", { head: "h1", prs: [41] })), "pr_note")).toEqual([]);
});

test("a review request nobody fits is final at its head, said on the wait, and asked once again at a new head", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "standard" });
  const first = await feed(h, event("pull_request.labeled", { number: 56, label: "ship", actor: "maya" }));
  expect(calls(first, "pr_request_review")).toEqual([{ repo: REPO, number: 56, head: "h1" }]);
  const why = "github.pr_request_review has no plan that renders its request: nobody fits on acme/api: no suggested or recent reviewer with write access other than its author";
  await said(h, `review:${REPO.toLowerCase()}#56@h1`, "pr_request_review", "refused", why);
  // Past the ten-minute backoff the same head asks nothing again, and the wait carries the reason.
  await rows(h, "update mod_ship.asks set at = now() - interval '11 minutes' where number = 56 and kind = 'review' returning 1");
  const after = await feed(h, event("status", { head: "h1", prs: [56] }));
  expect(calls(after, "pr_request_review")).toEqual([]);
  expect(await waitRow(h, 56)).toMatchObject({ state: "active", wait_code: "approval", wait_why: expect.stringContaining("nobody fits on acme/api") });
  // A new head is a fresh ask, once.
  await h.facts({ needsApproval: true, tier: "standard", head: "h2" });
  const moved = await feed(h, event("check_run.completed", { head: "h2", prs: [56] }));
  expect(calls(moved, "pr_request_review")).toEqual([{ repo: REPO, number: 56, head: "h2" }]);
});

test("a review request the GitHub App cannot send is final at its head", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "standard" });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 57, label: "ship", actor: "maya" })), "pr_request_review")).toHaveLength(1);
  await said(h, `review:${REPO.toLowerCase()}#57@h1`, "pr_request_review", "refused", "the install App is not installed on acme/api, or has not accepted what this write needs, so nothing was filed");
  await rows(h, "update mod_ship.asks set at = now() - interval '11 minutes' where number = 57 and kind = 'review' returning 1");
  const notInstalled = await feed(h, event("status", { head: "h1", prs: [57] }));
  expect(calls(notInstalled, "pr_request_review")).toEqual([]);
  expect(await waitRow(h, 57)).toMatchObject({ state: "active", wait_code: "approval", wait_why: expect.stringContaining("nothing was filed") });
  // An App-only connection whose App is not set up reads the same: no further ask at this head.
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "standard" });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 58, label: "ship", actor: "maya" })), "pr_request_review")).toHaveLength(1);
  await said(h, `review:${REPO.toLowerCase()}#58@h1`, "pr_request_review", "refused", "github's install App is not set up, so nothing was filed");
  await rows(h, "update mod_ship.asks set at = now() - interval '11 minutes' where number = 58 and kind = 'review' returning 1");
  const noApp = await feed(h, event("status", { head: "h1", prs: [58] }));
  expect(calls(noApp, "pr_request_review")).toEqual([]);
  expect(await waitRow(h, 58)).toMatchObject({ state: "active", wait_code: "approval", wait_why: expect.stringContaining("nothing was filed") });
});

test("a review request that failed transiently is asked again at the same head after the backoff", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "standard" });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 59, label: "ship", actor: "maya" })), "pr_request_review")).toEqual([{ repo: REPO, number: 59, head: "h1" }]);
  await said(h, `review:${REPO.toLowerCase()}#59@h1`, "pr_request_review", "failed", "the vendor refused the write: 502");
  expect(calls(await feed(h, event("status", { head: "h1", prs: [59] })), "pr_request_review")).toEqual([]);
  await rows(h, "update mod_ship.asks set at = now() - interval '11 minutes' where number = 59 and kind = 'review' returning 1");
  const again = await feed(h, event("status", { head: "h1", prs: [59] }));
  expect(calls(again, "pr_request_review")).toEqual([{ repo: REPO, number: 59, head: "h1" }]);
  expect(again).toContainEqual(expect.objectContaining({ tool: "pr_request_review", ref: `review:${REPO}#59@h1~2` }));
  // A refusal for any other reason is not final either: it retries once its doubled backoff passes.
  await said(h, `review:${REPO}#59@h1~2`, "pr_request_review", "refused", "github.pr_request_review has no plan that renders its request: the request could not be planned for another reason");
  await rows(h, "update mod_ship.asks set at = now() - interval '21 minutes' where number = 59 and kind = 'review' returning 1");
  expect(calls(await feed(h, event("status", { head: "h1", prs: [59] })), "pr_request_review")).toEqual([{ repo: REPO, number: 59, head: "h1" }]);
});

test("an approval is asked again with a wait that doubles, never held; the App that can't approve leaves it to a person at once, said once", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "trivial" });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 42, label: "ship", actor: "maya" })), "pr_approve")).toHaveLength(1);
  for (const ago of [11, 21, 41]) {
    await h.db.owner.pool.query(`update mod_ship.asks set at = now() - interval '${ago} minutes' where kind = 'approve'`);
    expect(calls(await feed(h, event("status", { head: "h1", prs: [42] })), "pr_approve")).toHaveLength(1);
  }
  await feed(h, event("status", { head: "h1", prs: [42] }));
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "approving" });
  // The App isn't installed on the repo (or opened the PR): a person approves it, said at once, and Ship asks a relevant review.
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "trivial", head: "h5" });
  await feed(h, event("pull_request.labeled", { number: 43, label: "ship", actor: "maya" }));
  const held = await said(h, `approve:${REPO.toLowerCase()}#43@h5`, "pr_approve", "refused", "refused (refused): acme/api#43: approval needs a person (the GitHub App isn't installed on this repo with pull requests write)");
  expect(calls(held, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("the GitHub App can't approve it (the GitHub App isn't installed on this repo with pull requests write): a person approves it") })]);
  expect(calls(held, "pr_request_review")).toEqual([{ repo: REPO, number: 43, head: "h5" }]);
  // The App-only connection's own refusal (it can't send as the App) reads the same: a person approves it.
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "trivial", head: "h6" });
  await feed(h, event("pull_request.labeled", { number: 44, label: "ship", actor: "maya" }));
  const noApp = await said(h, `approve:${REPO.toLowerCase()}#44@h6`, "pr_approve", "refused", "refused (app_required): the install App is not installed on acme/api, or has not accepted what this write needs, so nothing was filed");
  expect(calls(noApp, "pr_note")).toEqual([expect.objectContaining({ body: expect.stringContaining("a person approves it") })]);
  expect(await waitRow(h)).toMatchObject({ state: "active", wait_code: "app_cannot_approve" });
});

test("a PR the App both opened and authored is held for a person with no approval call, so no expected refusal is filed", async () => {
  const TASK = "7d1c2f9e-3b2a-4c1d-9e8f-0a1b2c3d4e5f";
  const asks = async (number: number) => calls(await feed(h, event("pull_request.labeled", { number, label: "ship", actor: "maya" })), "pr_approve");
  // A fleet task's PR, the App's: GitHub would refuse its own approval; the hold takes no call and asks a reviewer.
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "trivial", head: "h7", task: TASK, authorBot: true });
  const fleet = await feed(h, event("pull_request.labeled", { number: 47, label: "ship", actor: "maya" }));
  expect(calls(fleet, "pr_approve")).toEqual([]);
  expect(calls(fleet, "pr_request_review")).toEqual([{ repo: REPO, number: 47, head: "h7" }]);
  // A round at the same head sends no approval call, and asks no second review.
  const again = await feed(h, event("status", { head: "h7", prs: [47] }));
  expect(calls(again, "pr_approve")).toEqual([]);
  expect(calls(again, "pr_request_review")).toEqual([]);
  expect(await waitRow(h, 47)).toMatchObject({ state: "active", wait_code: "app_cannot_approve" });
  // The kernel opened it for the owner's app code: the same hold, with no approval call.
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "trivial", head: "h8", published: true, authorBot: true });
  const own = await feed(h, event("pull_request.labeled", { number: 48, label: "ship", actor: "maya" }));
  expect(calls(own, "pr_approve")).toEqual([]);
  expect(calls(own, "pr_request_review")).toEqual([{ repo: REPO, number: 48, head: "h8" }]);
  expect(await waitRow(h, 48)).toMatchObject({ state: "active", wait_code: "app_cannot_approve" });
  // A task's PR opened with the owner's token is a person's: the App's approval of it is not refused, so it asks.
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "trivial", head: "h9", task: TASK });
  expect(await asks(49)).toEqual([expect.objectContaining({ repo: REPO, number: 49, head: "h9" })]);
  // A bot's PR with no task or publication record is not the App's own either.
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "trivial", head: "h10", authorBot: true });
  expect(await asks(50)).toEqual([expect.objectContaining({ repo: REPO, number: 50, head: "h10" })]);
  // A PR the App didn't open still asks its approval.
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "trivial", head: "h11" });
  expect(await asks(51)).toEqual([expect.objectContaining({ repo: REPO, number: 51, head: "h11" })]);
});

test("the App's approve setting is checked, defaults per preset, and raising it is the owner's", async () => {
  h = await fresh();
  const { validateSettings, plan } = await import("../src/tools.ts");
  expect(effective(ship, REPO, [])?.by_tier).toEqual({ skip: { approve: "off", merge: "ready" }, trivial: { approve: "on", merge: "ready" }, standard: { approve: "observe", merge: "ready" }, sensitive: { approve: "off", merge: "ready" } });
  expect(effective({ repos: { [REPO]: "full" } }, REPO, [])?.by_tier).toEqual({ skip: { approve: "off", merge: "ready" }, trivial: { approve: "on", merge: "ready" }, standard: { approve: "on", merge: "ready" }, sensitive: { approve: "on", merge: "ready" } });
  expect(validateSettings({ settings: { ship: { repos: { [REPO]: { by_tier: { standard: { approve: "sometimes" } } } } } } })).toMatchObject({ ok: false });
  expect(validateSettings({ settings: { ship: { repos: { [REPO]: { by_tier: { skip: { approve: "on" } } } } } } })).toMatchObject({ ok: false });
  expect(validateSettings({ settings: { ship: { repos: { [REPO]: { by_tier: { standard: { approve: "on" } } } } } } })).toEqual({ ok: true });
  expect(plan({ repo: REPO, change: { by_tier: { standard: { approve: "on" } } } }, ship, false, []).loosened).toEqual([`${REPO}.by_tier.standard.approve`]);
  expect(plan({ repo: REPO, change: { by_tier: { trivial: { approve: "observe" } } } }, ship, false, []).loosened).toEqual([]);
});

test("an App approval left on an earlier head is dismissed before anything else, whatever the tier's approve says, then the PR approves or merges", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const dismissal = (n: number, head: string) => expect.objectContaining({ kind: "call", connection: "github_approve", tool: "pr_approve", args: { repo: REPO, number: n, head, dismiss_only: true, ask: expect.stringMatching(/^ship:/) }, ref: `unapprove:${REPO.toLowerCase()}#${n}@${head}` });
  // Green and passing, but the App's approval of the earlier commit still stands: it is dismissed first, once, and nothing merges.
  await h.facts({ tier: "sensitive", staleApproval: true });
  expect(without(await feed(h, event("pull_request.labeled", { number: 45, label: "ship", actor: "maya" })), "pr_note")).toEqual([dismissal(45, "h1")]);
  expect(await feed(h, event("status", { head: "h1", prs: [45] }))).toEqual([]);
  // Pending checks or a fix in progress don't hold it back: the earlier approval goes first, whatever else is waited for.
  await h.facts({ tier: "sensitive", staleApproval: true, checks: { state: "pending", failing: 0 }, head: "h2" });
  expect(without(await feed(h, event("check_run.completed", { head: "h2", prs: [45] })), "pr_note")).toEqual([dismissal(45, "h2")]);
  await h.facts({ tier: "sensitive", staleApproval: true });
  // Dismissed: the record is gone, and the merge goes as before.
  await h.facts({ tier: "sensitive" });
  expect(without(await feed(h, event("status", { head: "h1", prs: [45] })), "pr_note")).toEqual([merge(45, "h1")]);
});

test("a batch of check events makes one round per adopted PR, at the PR as it is last, and no read for a PR Ship holds no row for", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "pending", failing: 0 } });
  for (const n of [7, 8, 9]) await feed(h, event("pull_request.labeled", { number: n, label: "ship", actor: "maya" }));
  // The PRs go green before the batch, so each one's round asks for its merge.
  await h.facts({ checks: { state: "green", failing: 0 } });
  const before = (await h.asked()).length;
  // 60 check events at one instant across three adopted PRs and one nobody handed over.
  const batch = Array.from({ length: 60 }, (_, i) => event("check_run.completed", { head: "h1", prs: [[7, 8, 9][i % 3]!, ...(i % 20 === 0 ? [99] : [])] }));
  const first = await feedRaw(h, ...batch);
  const asked = (await h.asked()).slice(before);
  expect(asked.map((a) => a.number).sort()).toEqual([7, 8, 9]);
  expect(asked.some((a) => a.number === 99)).toBe(false);
  // The batch puts each PR off once and the work pass rounds it once: a merge for each, and a replay of the batch asks nothing again.
  expect(calls(first, "pr_merge").length).toBe(3);
  const again = (await h.asked()).length;
  expect(await feedRaw(h, ...batch)).toEqual([]);
  expect((await h.asked()).length).toBe(again);
});

test("a batch makes one round per PR whatever its events: reviews, comments and checks of one PR read it once", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "pending", failing: 0 } });
  for (const n of [140, 141]) await feed(h, event("pull_request.labeled", { number: n, label: "ship", actor: "maya" }));
  await h.facts({});
  const before = (await h.asked()).length;
  const batch = [140, 141].flatMap((n) => [
    event("pull_request_review.submitted", { number: n }),
    event("pull_request_review_comment.created", { number: n }),
    event("pull_request_review_comment.created", { number: n }),
    event("issue_comment.created", { number: n, pr: true }),
    event("check_run.completed", { head: "h1", prs: [n] }),
  ]);
  const out = await feedRaw(h, ...batch);
  expect((await h.asked()).slice(before).map((a) => a.number).sort()).toEqual([140, 141]);
  expect(calls(out, "pr_merge").map((a) => a.number).sort()).toEqual([140, 141]);
});

test("a batch starts no round once too little of its call is left: those PRs, held ones too, are the tick's, first in line", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const prs = [150, 151, 152];
  for (const n of prs) await feed(h, event("pull_request.labeled", { number: n, label: "ship", actor: "maya" }));
  // 152 waits on a person (no wait is stored as a hold): a new head is read like any other.
  await rows(h, "update mod_ship.adoptions set wait_code = 'capped', wait_why = 'the round cap (5) is reached' where number = 152");
  await h.facts({ head: "h2" });
  const before = (await h.asked()).length;
  // A call that starts with less room than one round needs.
  const r = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: prs.map((n) => event("pull_request_review.submitted", { number: n })) }, 14_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  expect(calls(r.value as Out[], "pr_merge")).toEqual([]);
  expect((await h.asked()).length).toBe(before);
  // The tick rounds them all, the held one included, and each merges.
  const merged = calls(await tick(h), "pr_merge").map((a) => Number(a.number));
  expect(merged.sort()).toEqual(prs);
  expect((await rows(h, "select state from mod_ship.adoptions where number = 152"))[0]).toEqual({ state: "active" });
});

// Ship stopped cancelling fixes on their own pushes (12-10): the push's receipt (`code.pushed`) marks the fix, and the run's end
// closes it at once, whatever the round saw of the new head before.
test("a fix's own push never cancels it: the push is marked, and the run's end closes it and goes on at the new head", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#95:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 95, label: "ship", actor: "maya" })))).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t95", [marker]);
  await taskEvent(h, "attempt.started", "t95");
  // Its push lands while the run still works: the new head's round closes nothing and files nothing.
  await taskEventWith(h, "code.pushed", "t95", { repo: REPO, branch: "agent/1/x", head: "h2" });
  expect((await rows(h, "select pushed, run = 'ended' as ended from mod_ship.fixes where task = 't95'"))[0]).toEqual({ pushed: "h2", ended: false });
  await h.facts({ head: "h2" });
  const pushed = await feed(h, event("pull_request.synchronize", { number: 95, head: "h2" }));
  expect(pushed.filter((e) => e.kind === "close_marked" || e.kind === "create_task")).toEqual([]);
  expect(await waitRow(h, 95)).toMatchObject({ wait_code: "fix_working" });
  // The run ends: the fix is closed as done by its push, and the PR merges at its new head in the same pass.
  const ended = await taskEvent(h, "attempt.done", "t95");
  expect(ended).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("its push landed") }), merge(95, "h2")]));
});

// The runtime may drop a stale wake before it writes any attempt row: a fix that never hears an attempt event still ends.
test("a queued fix that gets no attempt event at all ends after an hour and is asked afresh after its backoff", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#96:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 96, label: "ship", actor: "maya" })))).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t96", [marker]);
  expect(await waitRow(h, 96)).toMatchObject({ wait_code: "fix_queued" });
  // The round's own deadline is the bound: no event comes, the hour passes.
  expect((await rows(h, "select next_at <= now() + interval '1 hour' as bounded from mod_ship.due where number = 96"))[0]).toEqual({ bounded: true });
  await h.db.owner.pool.query("update mod_ship.fixes set at = now() - interval '61 minutes' where number = 96");
  await dueNow(h, 96);
  expect(await tick(h)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("did not start within an hour") })]));
  expect(await waitRow(h, 96)).toMatchObject({ wait_code: "fix_backoff" });
  await h.db.owner.pool.query("update mod_ship.fixes set ended_at = now() - interval '11 minutes' where number = 96");
  await dueNow(h, 96);
  expect(tasks(await tick(h))).toEqual([expect.objectContaining({ markers: [`${marker}:r2`] })]);
});

// The kernel's `task.unarmed` (core/src/work/unarmed.ts) ends a fix whose run finished cleanly with nothing armed: no idle clock.
test("a fix whose run finished cleanly waits on the kernel's word, not a clock: task.unarmed ends it, once, and it is asked afresh", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#130:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 130, label: "ship", actor: "maya" })))).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t130", [marker]);
  await taskEvent(h, "attempt.started", "t130");
  await taskEvent(h, "attempt.done", "t130");
  // Its run may have armed a reminder or a child: past the idle grace the round still waits, for the kernel's word.
  await h.db.owner.pool.query("update mod_ship.fixes set at = now() - interval '30 minutes' where number = 130");
  await dueNow(h, 130);
  expect((await tick(h)).filter((e) => e.kind === "close_marked" || e.kind === "create_task")).toEqual([]);
  expect(await waitRow(h, 130)).toMatchObject({ wait_code: "fix_settling" });
  expect(await dueIn(h, 130)).toBeGreaterThan(2 * 60 * 60);
  // The kernel says nothing is left to wake it: the handler records it and asks for the work pass (the world runs it), whose round
  // asks the kernel to close the task only while it is still unarmed. The fix stays open until that close comes back as
  // `task.cancelled`; then the PR backs off before asking again.
  const unarmed = { position: String(nextPos()), kind: "task.unarmed", taskId: "t130", body: { module: "ship", agent: "a1", number: 5, item: "i1" } };
  const asked = (await op(h, "subscriber:ship.on_task", { events: [unarmed] })) as Out[];
  expect(asked).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], unarmed_item: "i1", body: expect.stringContaining("nothing left to carry it on") })]));
  expect(await rows(h, "select run, unarmed_item from mod_ship.fixes where number = 130")).toEqual([{ run: "idle", unarmed_item: "i1" }]);
  expect(await waitRow(h, 130)).toMatchObject({ wait_code: "fix_settling" });
  // The kernel's lock let the close through: its cancellation ends the fix, and the PR backs off to ask again.
  await taskEvent(h, "task.cancelled", "t130");
  expect(await rows(h, "select run from mod_ship.fixes where number = 130")).toEqual([{ run: "ended" }]);
  expect(await waitRow(h, 130)).toMatchObject({ wait_code: "fix_backoff" });
  // A re-delivery and the same word again at a new position end nothing more.
  for (const again of [unarmed, { ...unarmed, position: String(nextPos()) }]) {
    expect(((await op(h, "subscriber:ship.on_task", { events: [again] })) as Out[]).filter((e) => e.kind === "close_marked" || e.kind === "create_task")).toEqual([]);
  }
  await h.db.owner.pool.query("update mod_ship.fixes set ended_at = now() - interval '11 minutes' where number = 130");
  await dueNow(h, 130);
  expect(tasks(await tick(h))).toEqual([expect.objectContaining({ markers: [`${marker}:r2`] })]);
});

test("task.unarmed for a task that is no Ship fix changes nothing; one for a fix whose push landed closes it as landed", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#131:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 131, label: "ship", actor: "maya" })))).toHaveLength(1);
  await taskEvent(h, "task.created", "t131", [marker]);
  const before = await rows(h, "select marker, run, at from mod_ship.fixes order by marker");
  expect(await taskEventWith(h, "task.unarmed", "t-other", { module: "ship", agent: "a1", number: 9, item: "i9" })).toEqual([]);
  expect(await rows(h, "select marker, run, at from mod_ship.fixes order by marker")).toEqual(before);
  // A fix that pushed: the round's own path closes it (after its intent check) and goes on at the new head.
  await taskEvent(h, "attempt.started", "t131");
  await taskEventWith(h, "code.pushed", "t131", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2" });
  await taskEvent(h, "attempt.done", "t131");
  // The run's end already closed it as landed; the kernel's word after it finds nothing open.
  expect((await rows(h, "select run = 'ended' as ended from mod_ship.fixes where task = 't131'"))[0]).toEqual({ ended: true });
  expect((await taskEventWith(h, "task.unarmed", "t131", { module: "ship", agent: "a1", number: 5, item: "i2" })).filter((e) => e.kind === "close_marked")).toEqual([]);
});

test("a run that starts after the kernel's word keeps the fix; under the kill switch the word waits for the round", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#134:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 134, label: "ship", actor: "maya" })))).toHaveLength(1);
  await taskEvent(h, "task.created", "t134", [marker]);
  await taskEvent(h, "attempt.started", "t134");
  await taskEvent(h, "attempt.done", "t134");
  await h.setting("ship_paused", true);
  await taskEventWith(h, "task.unarmed", "t134", { module: "ship", agent: "a1", number: 5, item: "i1" });
  // Paused: no round runs, so the Engineer's task is left alone.
  await dueNow(h, 134);
  expect((await tick(h)).filter((e) => e.kind === "close_marked")).toEqual([]);
  // New words woke the task before the round: its run is at work again, and the earlier word no longer ends it.
  await taskEvent(h, "attempt.started", "t134");
  await h.setting("ship_paused", false);
  await dueNow(h, 134);
  expect((await tick(h)).filter((e) => e.kind === "close_marked")).toEqual([]);
  expect(await rows(h, "select run <> 'ended' as open, unarmed_item from mod_ship.fixes where number = 134")).toEqual([{ open: true, unarmed_item: null }]);
  // The retried run ends with nothing armed: core reports the same item again for that execution, and the fix ends on it.
  await taskEvent(h, "attempt.done", "t134");
  await taskEventWith(h, "task.unarmed", "t134", { module: "ship", agent: "a1", number: 5, item: "i1" });
  await dueNow(h, 134);
  expect(await tick(h)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], unarmed_item: "i1" })]));
});

// A run parked at its task's own spend cap (`Task spend cap reached`) is the kernel's to resume once there is room: ending it and
// asking the fix afresh would give the same work a fresh task budget.
test("a fix parked at its task's spend cap is kept for the kernel's resume, not ended and asked afresh", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#135:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 135, label: "ship", actor: "maya" })))).toHaveLength(1);
  await taskEvent(h, "task.created", "t135", [marker]);
  await taskEvent(h, "attempt.started", "t135");
  const cap = "Task spend cap reached: this task's settled spend and running calls come to $20.00 of $20.00 (settings.task_usd) and its next call needs $2.00";
  await taskEventWith(h, "attempt.failed", "t135", { why: cap });
  expect(await rows(h, "select run from mod_ship.fixes where number = 135")).toEqual([{ run: "capped" }]);
  expect(await waitRow(h, 135)).toMatchObject({ wait_code: "fix_capped" });
  // The kernel's word carries the same reason: it is no close, and no idle grace ends the fix either.
  const unarmed = { position: String(nextPos()), kind: "task.unarmed", taskId: "t135", body: { module: "ship", agent: "a1", number: 135, item: "i1", why: "parked", reason: cap } };
  expect(((await op(h, "subscriber:ship.on_task", { events: [unarmed] })) as Out[]).filter((e) => e.kind === "close_marked" || e.kind === "create_task")).toEqual([]);
  expect(await rows(h, "select run, unarmed_item from mod_ship.fixes where number = 135")).toEqual([{ run: "capped", unarmed_item: null }]);
  await h.db.owner.pool.query("update mod_ship.fixes set at = now() - interval '61 minutes' where number = 135");
  await dueNow(h, 135);
  expect((await tick(h)).filter((e) => e.kind === "close_marked" || e.kind === "create_task")).toEqual([]);
  expect(await waitRow(h, 135)).toMatchObject({ wait_code: "fix_capped" });
  // The kernel resumes it when there is room: its run starts, the task is at work again, and a clean finish ends it as before.
  await taskEvent(h, "attempt.started", "t135");
  expect(await rows(h, "select run from mod_ship.fixes where number = 135")).toEqual([{ run: "working" }]);
  await taskEvent(h, "attempt.done", "t135");
  expect((await taskEventWith(h, "task.unarmed", "t135", { module: "ship", agent: "a1", number: 135, item: "i2" })).filter((e) => e.kind === "close_marked")).toHaveLength(1);
});

test("a clean finish whose report never reaches Ship (made before Ship read the event) ends after three quiet hours", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#133:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 133, label: "ship", actor: "maya" })))).toHaveLength(1);
  await taskEvent(h, "task.created", "t133", [marker]);
  await taskEvent(h, "attempt.started", "t133");
  await taskEvent(h, "attempt.done", "t133");
  await h.db.owner.pool.query("update mod_ship.fixes set at = now() - interval '181 minutes' where number = 133");
  await dueNow(h, 133);
  expect(await tick(h)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("quiet for hours") })]));
});

// Core reports every run end with nothing armed (task.unarmed, why idle | parked | refused): Ship ends the fix on the report and asks
// afresh after its backoff, and keeps no clock of its own for a run end (a hook wait such as github_wait is armed: no report, no close).
for (const [why, n] of [["parked", 136], ["refused", 137]] as const) {
  test(`a ${why} run is ended by the kernel's task.unarmed (why ${why}) and asked afresh after the backoff`, async () => {
    h = await fresh();
    await h.setting("ship", ship);
    await h.facts({ review: { passed: false, open_findings: 1 } });
    const marker = `ship:fix:${REPO}#${n}:h1:g1:review`;
    expect(tasks(await feed(h, event("pull_request.labeled", { number: n, label: "ship", actor: "maya" })))).toHaveLength(1);
    await taskEvent(h, "task.created", `t${n}`, [marker]);
    await taskEvent(h, "attempt.started", `t${n}`);
    await taskEvent(h, why === "parked" ? "attempt.failed" : "attempt.refused", `t${n}`);
    // No word yet: no 10-minute close either.
    await h.db.owner.pool.query("update mod_ship.fixes set at = now() - interval '30 minutes' where number = $1", [n]);
    await dueNow(h, n);
    expect((await tick(h)).filter((e) => e.kind === "close_marked" || e.kind === "create_task")).toEqual([]);
    expect(await waitRow(h, n)).toMatchObject({ wait_code: "fix_settling" });
    const word = { position: String(nextPos()), kind: "task.unarmed", taskId: `t${n}`, body: { module: "ship", agent: "a1", number: n, item: "i1", why, reason: `the run ${why}` } };
    const asked = (await op(h, "subscriber:ship.on_task", { events: [word] })) as Out[];
    expect(asked).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], unarmed_item: "i1" })]));
    await taskEvent(h, "task.cancelled", `t${n}`);
    expect(await waitRow(h, n)).toMatchObject({ wait_code: "fix_backoff" });
    await h.db.owner.pool.query("update mod_ship.fixes set ended_at = now() - interval '11 minutes' where number = $1", [n]);
    await dueNow(h, n);
    expect(tasks(await tick(h))).toEqual([expect.objectContaining({ markers: [`${marker}:r2`] })]);
  });
}

test("a run that ended while its task waits (a github_wait is armed, so no task.unarmed) is not closed by any 10-minute clock", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#138:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 138, label: "ship", actor: "maya" })))).toHaveLength(1);
  await taskEvent(h, "task.created", "t138", [marker]);
  await taskEvent(h, "attempt.started", "t138");
  await taskEvent(h, "attempt.done", "t138");
  await h.db.owner.pool.query("update mod_ship.fixes set at = now() - interval '2 hours' where number = 138");
  await dueNow(h, 138);
  expect((await tick(h)).filter((e) => e.kind === "close_marked" || e.kind === "create_task")).toEqual([]);
  expect(await waitRow(h, 138)).toMatchObject({ wait_code: "fix_settling" });
});

// Owner, 11-22 and 12-10: no caps, convergence rules or attempt limits on findings; the caps bound CI and conflict work only.
// Live 12-10: ~20 adoptions stayed held long after their PRs merged. A PR's close ends its adoption whatever its state and whatever
// the repo's settings now; the rows a migration made active are read from GitHub on the first pass.
test("a PR's close ends its adoption whatever its state: a stopped one, and one on a repo Ship is now off for", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 98, 'stopped', 'label', 'h1'), ($1, 99, 'active', 'label', 'h1')", [REPO]);
  await feed(h, event("pull_request.closed", { number: 98, merged: true }));
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { enabled: false } } });
  await feed(h, event("pull_request.closed", { number: 99, merged: false }));
  expect(await rows(h, "select a.number, state, d.next_at from mod_ship.adoptions a left join mod_ship.due d using (repo, number) where a.number in (98, 99) order by a.number")).toEqual([
    { number: 98, state: "closed", next_at: null },
    { number: 99, state: "closed", next_at: null },
  ]);
});

// Live 12-10: a conflict fix merged the base in and restored code the PR deliberately deletes; CI stayed green. A conflict
// fix's merge is checked against the PR's own change when it was asked: one that undid it is asked again with what it undid.
test("a conflict fix whose merge brings back a file the PR deletes is no repair: it is asked again, naming the file", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const B1 = "1".repeat(40);
  await h.facts({ dirty: true, changes: { base: B1, files: [{ path: "src/old.ts", status: "removed" }, { path: "src/new.ts", status: "added" }, { path: "src/kept.ts", status: "modified" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 120, label: "ship", actor: "maya" })));
  expect(fix).toEqual([expect.objectContaining({ title: expect.stringContaining("fix conflicts") })]);
  const marker = String(fix[0]?.markers && (fix[0].markers as string[])[0]);
  await taskEvent(h, "task.created", "t120", [marker]);
  await taskEvent(h, "attempt.started", "t120");
  await taskEventWith(h, "code.pushed", "t120", { repo: REPO, branch: "agent/1/x", head: "h2" });
  // Its merge brought src/old.ts back (the PR's diff no longer deletes it, and the base never touched it).
  await h.facts({ head: "h2", dirty: false, changes: { base: "2".repeat(40), files: [{ path: "src/new.ts", status: "added" }, { path: "src/kept.ts", status: "modified" }], base_changed: ["src/other.ts"] } });
  const ended = await taskEvent(h, "attempt.done", "t120");
  expect(ended).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("undid the pull request's own change (src/old.ts") })]));
  expect(tasks(ended)).toEqual([expect.objectContaining({ title: expect.stringContaining("fix intent"), body: expect.stringContaining("src/old.ts (the PR deletes it; the merge brought it back)") })]);
  expect(calls(ended, "pr_merge")).toEqual([]);
});

test("a conflict fix that closes its own task before its run's end is still checked against the PR's own change", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ dirty: true, changes: { base: "1".repeat(40), files: [{ path: "src/old.ts", status: "removed" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 121, label: "ship", actor: "maya" })));
  const marker = String(fix[0]?.markers && (fix[0].markers as string[])[0]);
  await taskEvent(h, "task.created", "t121", [marker]);
  await taskEvent(h, "attempt.started", "t121");
  await taskEventWith(h, "code.pushed", "t121", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", dirty: false, changes: { base: "2".repeat(40), files: [] } });
  // The kernel says the task is done before its run's end: the round still checks the merge, and asks the fix again.
  const done = await taskEvent(h, "task.done", "t121");
  expect(tasks(done)).toEqual([expect.objectContaining({ title: expect.stringContaining("fix intent"), body: expect.stringContaining("src/old.ts") })]);
  expect(calls(done, "pr_merge")).toEqual([]);
});

test("a conflict fix whose merge keeps the PR's change, or loses a file only because the base itself changed it, lands as is", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ dirty: true, changes: { base: "1".repeat(40), files: [{ path: "src/old.ts", status: "removed" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 121, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t121", [marker]);
  await taskEvent(h, "attempt.started", "t121");
  await taskEventWith(h, "code.pushed", "t121", { repo: REPO, branch: "agent/1/x", head: "h2" });
  // The base deleted src/old.ts too, so the PR's diff no longer shows it: that is the base's change, not the merge undoing the PR's.
  await h.facts({ head: "h2", dirty: false, changes: { base: "2".repeat(40), files: [], base_changed: ["src/old.ts"], base_removed: ["src/old.ts"] } });
  const ended = await taskEvent(h, "attempt.done", "t121");
  expect(ended).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("its push landed") }), merge(121, "h2")]));
  expect(tasks(ended)).toEqual([]);
});

test("a file the base added after the PR branched is not flagged when the conflict merge keeps it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "src/pages/setup.test.tsx", status: "added" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 160, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  expect((await h.db.owner.pool.query("select intent from mod_ship.fixes where marker = $1", [marker])).rows).toEqual([{ intent: { v: 2, base: MERGE, head: "h1", cut: false, files: { "src/pages/setup.test.tsx": "added" } } }]);
  await taskEvent(h, "task.created", "t160", [marker]);
  await taskEvent(h, "attempt.started", "t160");
  await taskEventWith(h, "code.pushed", "t160", { repo: REPO, branch: "agent/1/x", head: "h2" });
  // Main's version of the test file is no longer "added" in the PR's diff: the merge-base compare says the base changed it.
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [{ path: "src/pages/setup.test.tsx", status: "modified" }], base_changed: ["src/pages/setup.test.tsx"], head_renamed: [] } });
  const ended = await taskEvent(h, "attempt.done", "t160");
  expect(tasks(ended)).toEqual([]);
  expect(ended).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("its push landed") }), merge(160, "h2")]));
});

test("a PR-added file the conflict merge renamed because the base took its number is not flagged", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "migrations/028_people_excluded.sql", status: "added" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 161, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t161", [marker]);
  await taskEvent(h, "attempt.started", "t161");
  await taskEventWith(h, "code.pushed", "t161", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [{ path: "migrations/029_people_excluded.sql", status: "added" }], base_changed: ["migrations/028_ask_auto_resolved.sql"], head_renamed: [{ from: "migrations/028_people_excluded.sql", to: "migrations/029_people_excluded.sql" }] } });
  const ended = await taskEvent(h, "attempt.done", "t161");
  expect(tasks(ended)).toEqual([]);
  expect(ended).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("its push landed") }), merge(161, "h2")]));
});

test("a genuinely dropped addition and a restored deletion are still flagged", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "src/old.ts", status: "removed" }, { path: "src/dropped.ts", status: "added" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 162, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t162", [marker]);
  await taskEvent(h, "attempt.started", "t162");
  await taskEventWith(h, "code.pushed", "t162", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [], base_changed: [], head_renamed: [] } });
  const ended = await taskEvent(h, "attempt.done", "t162");
  const intent = tasks(ended)[0];
  expect(intent).toMatchObject({ title: expect.stringContaining("fix intent") });
  expect(intent?.body).toEqual(expect.stringContaining("src/old.ts (the PR deletes it; the merge brought it back)"));
  expect(intent?.body).toEqual(expect.stringContaining("src/dropped.ts (the PR adds it; the merge dropped it)"));
  expect(calls(ended, "pr_merge")).toEqual([]);
});

test("a head the compare cannot relate directly to the captured head holds the PR for a person, never merging unverified", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "migrations/028_people_excluded.sql", status: "added" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 164, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t164", [marker]);
  await taskEvent(h, "attempt.started", "t164");
  await taskEventWith(h, "code.pushed", "t164", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [{ path: "migrations/029_people_excluded.sql", status: "added" }], base_changed: [], head_renamed: null } });
  const ended = await taskEvent(h, "attempt.done", "t164");
  expect(calls(ended, "pr_merge")).toEqual([]);
  expect(tasks(ended)).toEqual([]);
  expect(ended).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("could not verify the conflict merge") })]));
  expect(await waitRow(h, 164)).toMatchObject({ state: "active", wait_code: "intent_unverified", wait_why: expect.stringContaining("the captured head could not be compared") });
  // An explicit hand-off resumes the PR without waiting on the hold.
  const handed = await feed(h, event("issue_comment.created", { number: 164, pr: true }, { author: "maya", text: "/ship" }));
  expect(handed).toEqual(expect.arrayContaining([merge(164, "h2")]));
});

test("a base comparison at GitHub's file cap holds a missing added path for a person, not as dropped", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "src/added.ts", status: "added" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 165, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t165", [marker]);
  await taskEvent(h, "attempt.started", "t165");
  await taskEventWith(h, "code.pushed", "t165", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [], base_changed: [], base_cut: true, head_renamed: [] } });
  const ended = await taskEvent(h, "attempt.done", "t165");
  expect(calls(ended, "pr_merge")).toEqual([]);
  expect(tasks(ended)).toEqual([]);
  expect(await waitRow(h, 165)).toMatchObject({ state: "active", wait_code: "intent_unverified", wait_why: expect.stringContaining("base comparison reached its 300-file cap") });
});

test("a conflict merge whose intent capture was incomplete (more than 3,000 files) holds for a person", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", cut: true, files: [{ path: "src/added.ts", status: "added" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 166, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  expect((await h.db.owner.pool.query("select intent from mod_ship.fixes where marker = $1", [marker])).rows).toEqual([{ intent: { v: 2, base: MERGE, head: "h1", cut: true, files: { "src/added.ts": "added" } } }]);
  await taskEvent(h, "task.created", "t166", [marker]);
  await taskEvent(h, "attempt.started", "t166");
  await taskEventWith(h, "code.pushed", "t166", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [{ path: "src/added.ts", status: "added" }], base_changed: [], head_renamed: [] } });
  const ended = await taskEvent(h, "attempt.done", "t166");
  expect(calls(ended, "pr_merge")).toEqual([]);
  expect(tasks(ended)).toEqual([]);
  expect(await waitRow(h, 166)).toMatchObject({ state: "active", wait_code: "intent_unverified", wait_why: expect.stringContaining("file list was incomplete when its intent was captured") });
});

test("a PR deletion the base modified is still flagged when the conflict merge restores it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "src/old.ts", status: "removed" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 167, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t167", [marker]);
  await taskEvent(h, "attempt.started", "t167");
  await taskEventWith(h, "code.pushed", "t167", { repo: REPO, branch: "agent/1/x", head: "h2" });
  // The base modified src/old.ts, and the conflict merge restored the base's version instead of keeping the PR's deletion.
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [], base_changed: ["src/old.ts"], base_removed: [], head_renamed: [] } });
  const ended = await taskEvent(h, "attempt.done", "t167");
  const intent = tasks(ended)[0];
  expect(intent).toMatchObject({ title: expect.stringContaining("fix intent") });
  expect(intent?.body).toEqual(expect.stringContaining("src/old.ts (the PR deletes it; the merge brought it back)"));
  expect(calls(ended, "pr_merge")).toEqual([]);
});

test("a rebuilt base that no longer descends from the captured merge-base holds for a person", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "src/added.ts", status: "added" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 168, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t168", [marker]);
  await taskEvent(h, "attempt.started", "t168");
  await taskEventWith(h, "code.pushed", "t168", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [], base_changed: [], base_removed: [], base_unverified: true, head_renamed: [] } });
  const ended = await taskEvent(h, "attempt.done", "t168");
  expect(calls(ended, "pr_merge")).toEqual([]);
  expect(tasks(ended)).toEqual([]);
  expect(await waitRow(h, 168)).toMatchObject({ state: "active", wait_code: "intent_unverified", wait_why: expect.stringContaining("base branch no longer descends from the captured merge-base") });
});

test("an unverified conflict merge stays held across an unrelated new head and lifts only when the new head verifies", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "migrations/028_people_excluded.sql", status: "added" }] } });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 169, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t169", [marker]);
  await taskEvent(h, "attempt.started", "t169");
  await taskEventWith(h, "code.pushed", "t169", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [{ path: "migrations/029_people_excluded.sql", status: "added" }], base_changed: [], head_renamed: null } });
  await taskEvent(h, "attempt.done", "t169");
  expect(await waitRow(h, 169)).toMatchObject({ state: "active", wait_code: "intent_unverified" });
  // An unrelated push to a new head cannot clear the hold while the captured intent still cannot be verified.
  await h.facts({ head: "h3", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h3", files: [{ path: "migrations/029_people_excluded.sql", status: "added" }], base_changed: [], head_renamed: null } });
  const moved = await feed(h, event("pull_request.synchronize", { number: 169, head: "h3" }));
  expect(calls(moved, "pr_merge")).toEqual([]);
  expect(await waitRow(h, 169)).toMatchObject({ state: "active", wait_code: "intent_unverified", wait_why: expect.stringContaining("the captured head could not be compared") });
  // A head that verifies against the captured intent lifts the hold and resumes the PR.
  await h.facts({ head: "h4", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h4", files: [{ path: "migrations/029_people_excluded.sql", status: "added" }], base_changed: [], head_renamed: [{ from: "migrations/028_people_excluded.sql", to: "migrations/029_people_excluded.sql" }] } });
  const verified = await feed(h, event("pull_request.synchronize", { number: 169, head: "h4" }));
  expect(verified).toEqual(expect.arrayContaining([merge(169, "h4")]));
  expect(await rows(h, "select intent_unverified, intent_head, intent from mod_ship.adoptions where number = 169")).toEqual([{ intent_unverified: null, intent_head: null, intent: null }]);
});

test("an intent-only fix kept ending at one head reaches the capped hold after five empty fixes, and a hand-off clears it", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { wakes_per_head: null, ci_rounds: null, rounds: null } } } });
  const MERGE = "a".repeat(40), BASE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "src/dropped.ts", status: "added" }] } });
  const conflict = tasks(await throughRepair(h, event("pull_request.labeled", { number: 163, label: "ship", actor: "maya" })));
  const conflictMarker = String((conflict[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t163c", [conflictMarker]);
  await taskEvent(h, "attempt.started", "t163c");
  await taskEventWith(h, "code.pushed", "t163c", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", dirty: false, changes: { base: BASE, merge_base: MERGE, head: "h2", files: [], base_changed: [], head_renamed: [] } });
  const broken = await taskEvent(h, "attempt.done", "t163c");
  const first = tasks(broken)[0];
  expect(first).toMatchObject({ title: expect.stringContaining("fix intent"), markers: [`ship:fix:${REPO}#163:h2:g1:intent`] });
  let marker = String((first?.markers as string[])[0]);
  for (let n = 1; n <= 5; n++) {
    await taskEvent(h, "task.created", `t163-${n}`, [marker]);
    await taskEvent(h, "task.done", `t163-${n}`);
    if (n < 5) {
      expect(await waitRow(h, 163)).toMatchObject({ wait_code: "fix_backoff" });
      await h.db.owner.pool.query("update mod_ship.fixes set ended_at = now() - interval '3 hours' where number = 163");
      await dueNow(h, 163);
      const next = tasks(await tick(h));
      expect(next).toEqual([expect.objectContaining({ title: expect.stringContaining("fix intent"), markers: [`ship:fix:${REPO}#163:h2:g1:intent:r${n + 1}`] })]);
      marker = String((next[0]?.markers as string[])[0]);
    } else {
      expect(await waitRow(h, 163)).toMatchObject({ state: "active", wait_code: "capped", wait_why: expect.stringContaining("ended 5 times") });
      await dueNow(h, 163);
      expect(tasks(await tick(h))).toEqual([]);
    }
  }
  const handed = await feed(h, event("issue_comment.created", { number: 163, pr: true }, { author: "maya", text: "/ship" }));
  expect(await rows(h, "select intent_broken, intent_head, intent from mod_ship.adoptions where number = 163")).toEqual([{ intent_broken: null, intent_head: null, intent: null }]);
  expect(calls(handed, "pr_merge")).toEqual([expect.objectContaining({ repo: REPO, number: 163, head: "h2" })]);
});

test("the 0033 migration clears stale intent state on adoptions and old-shape intent on fixes", async () => {
  h = await fresh();
  const old = { base: "1".repeat(40), files: { "src/a.ts": "added" } };
  const current = { v: 2, base: "a".repeat(40), head: "h1", cut: false, files: { "src/a.ts": "added" } };
  await h.db.owner.pool.query(
    "insert into mod_ship.adoptions (repo, number, state, via, head, intent_broken, intent_head, intent, intent_unverified) values ($1, 170, 'active', 'label', 'h1', 'src/a.ts (the PR adds it; the merge dropped it)', 'h1', $2, null), ($1, 171, 'active', 'label', 'h1', null, null, null, 'could not check')",
    [REPO, JSON.stringify(old)],
  );
  await h.db.owner.pool.query(
    "insert into mod_ship.fixes (marker, repo, number, head, intent) values ('m1', $1, 170, 'h1', $2), ('m2', $1, 170, 'h1', $3), ('m3', $1, 170, 'h1', null)",
    [REPO, JSON.stringify(old), JSON.stringify(current)],
  );
  const migration = readFileSync(new URL("../migrations/0033_intent_merge_base.sql", import.meta.url), "utf8");
  const client = await h.db.owner.pool.connect();
  try {
    await client.query("begin");
    await client.query("set local search_path = mod_ship");
    await client.query(migration);
    await client.query("commit");
  } finally {
    client.release();
  }
  expect(await rows(h, "select number, intent_broken, intent_head, intent, intent_unverified from mod_ship.adoptions where number in (170, 171) order by number")).toEqual([
    { number: 170, intent_broken: null, intent_head: null, intent: null, intent_unverified: null },
    { number: 171, intent_broken: null, intent_head: null, intent: null, intent_unverified: null },
  ]);
  expect(await rows(h, "select marker, intent from mod_ship.fixes where marker in ('m1', 'm2', 'm3') order by marker")).toEqual([
    { marker: "m1", intent: null },
    { marker: "m2", intent: current },
    { marker: "m3", intent: null },
  ]);
});

// Live 12-10: Ship's conflict fix and the PR author's own merge of the base raced on one branch. One pusher at a time.
test("a push by someone else while a fix is queued ends that fix, and Ship takes the PR on from the new head", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ dirty: true });
  const fix = tasks(await throughRepair(h, event("pull_request.labeled", { number: 122, label: "ship", actor: "maya" })));
  const marker = String((fix[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t122", [marker]);
  // The author merges the base in themselves: a new head no receipt of the fix's names.
  await h.facts({ head: "h2", dirty: false });
  const raced = await feed(h, event("pull_request.synchronize", { number: 122, head: "h2" }));
  // Within the few minutes a fix's own receipt may take, the fix still holds the PR.
  expect(raced.filter((e) => e.kind === "close_marked" || e.tool === "pr_merge")).toEqual([]);
  // The round comes back when that grace ends, not at the fix's own deadline.
  expect(await dueIn(h, 122)).toBeLessThanOrEqual(125);
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '3 minutes' where number = 122");
  await dueNow(h, 122);
  const after = await tick(h);
  expect(after).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("another push moved") }), merge(122, "h2")]));
});

// 12-10: fix work thrown away when only the base was merged into the PR under it. A base merge (any fix kind) keeps the fix; a
// person's own push ends it.
test("a head moved only by a base merge keeps the fix at work; a push of someone's own commit ends it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 2 } });
  const marker = `ship:fix:${REPO}#123:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 123, label: "ship", actor: "maya" })))).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t123", [marker]);
  await taskEvent(h, "attempt.started", "t123");
  // GitHub's "Update branch": h2 merges the base into h1.
  await h.facts({ head: "h2", mergesOnly: true, review: { passed: false, open_findings: 2 } });
  await feed(h, event("pull_request.synchronize", { number: 123, head: "h2" }));
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '3 minutes' where number = 123");
  await dueNow(h, 123);
  const kept = await tick(h);
  expect(kept.filter((e) => e.kind === "close_marked" || e.tool === "pr_merge")).toEqual([]);
  expect((await h.asked()).filter((a) => "moved" in a)).toEqual([{ moved: { repo: REPO.toLowerCase(), number: 123, from: "h1", to: "h2" } }]);
  expect(await rows(h, "select run = 'ended' as ended, moved_to from mod_ship.fixes where number = 123")).toEqual([{ ended: false, moved_to: "h2" }]);
  // Next, someone pushes a commit of their own (h3): the fix's work is on a head that is gone, and it ends.
  await h.facts({ head: "h3", mergesOnly: false, review: { passed: false, open_findings: 2 } });
  await feed(h, event("pull_request.synchronize", { number: 123, head: "h3" }));
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '3 minutes' where number = 123");
  await dueNow(h, 123);
  const ended = await tick(h);
  expect(ended).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("another push moved") })]));
  expect((await h.asked()).filter((a) => "moved" in a).at(-1)).toEqual({ moved: { repo: REPO.toLowerCase(), number: 123, from: "h2", to: "h3" } });
});

test("a merge refused at its head is asked again within minutes, never held: a recheck before sending, a merge that collided", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  expect(await feed(h, event("pull_request.opened", { number: 30, head: "h1" }, { author: "aidenhq" }))).toEqual([merge(30, "h1")]);
  // The code host's recheck right before sending found the PR not ready: nothing was sent, and it is read again a minute later.
  expect(await outcome(h, "pr_merge", { repo: REPO, number: 30, head: "h1" }, "failed", "failed: no longer allowed, so nothing was sent: wait: GitHub has not said it can merge it yet (it reads UNKNOWN)")).toEqual([]);
  expect(await dueIn(h, 30)).toBeGreaterThan(0);
  expect(await dueIn(h, 30)).toBeLessThanOrEqual(60);
  expect(calls(await tick(h), "pr_merge")).toEqual([]);
  await dueNow(h, 30);
  expect((await tick(h)).filter((e) => e.tool === "pr_merge")).toEqual([merge(30, "h1")]);
  // GitHub refused it (two merges landed at once): asked again on a doubling wait from a minute.
  await outcome(h, "pr_merge", { repo: REPO, number: 30, head: "h1" }, "failed", "failed: the vendor refused the write: 405 Base branch was modified. Review and try the merge again.");
  expect(await dueIn(h, 30)).toBeGreaterThan(60);
  expect(await dueIn(h, 30)).toBeLessThanOrEqual(120);
  expect(await waitRow(h, 30)).toMatchObject({ state: "active" });
  // The default branch moving (the feed's push) makes the longest-refused PR due now, not after its wait.
  expect((await feed(h, event("push", { ref: "refs/heads/main" }))).filter((e) => e.tool === "pr_merge")).toEqual([merge(30, "h1")]);
  // A refusal of a head the PR has since moved off is no word on the new head.
  await h.facts({ task: "t1", head: "h2" });
  expect(calls(await feed(h, event("pull_request.synchronize", { number: 30, head: "h2" })), "pr_merge")).toEqual([{ repo: REPO, number: 30, head: "h2", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  expect(await outcome(h, "pr_merge", { repo: REPO, number: 30, head: "h1" }, "failed", "failed: the vendor refused the write: 409 Head branch was modified.")).toEqual([]);
  expect((await rows(h, "select head, merge_asked, refused from mod_ship.adoptions where number = 30"))[0]).toEqual({ head: "h2", merge_asked: "h2", refused: null });
});

test("a green PR GitHub has not yet said it can merge is read again within minutes on a doubling wait, never held, and merges once it can", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", settling: true });
  expect(calls(await feed(h, event("pull_request.opened", { number: 50, head: "h1" }, { author: "aidenhq" })), "pr_merge")).toEqual([]);
  expect(await waitRow(h, 50)).toMatchObject({ state: "active", wait_code: "settling" });
  expect(await dueIn(h, 50)).toBeLessThanOrEqual(60);
  for (const tries of [2, 3, 4]) {
    await h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '2 hours' where kind = 'settle'");
    await dueNow(h, 50);
    expect(calls(await tick(h), "pr_merge")).toEqual([]);
    expect((await rows(h, "select tries from mod_ship.asks where kind = 'settle'"))[0]).toEqual({ tries });
    expect(await waitRow(h, 50)).toMatchObject({ state: "active", wait_code: "settling" });
  }
  // A settle's read is no merge ask: a read that finds the PR ready merges at once. A push to the default branch brings it forward.
  await h.facts({ task: "t1" });
  expect((await feed(h, event("push", { ref: "refs/heads/main" }))).filter((e) => e.tool === "pr_merge")).toEqual([merge(50, "h1")]);
});

test("a PR moved onto another base by a person brings that base in before it merges, so CI runs against it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 }, base: "main" });
  await feed(h, event("pull_request.opened", { number: 51, head: "h1" }, { author: "aidenhq" }));
  await h.facts({ task: "t1", base: "release" });
  const round = await feed(h, event("status", { head: "h1", prs: [51] }));
  expect(calls(round, "pr_merge")).toEqual([]);
  expect(calls(round, "pr_update_branch")).toEqual([{ repo: REPO, number: 51, head: "h1" }]);
});

test("each move of the default branch makes the repo's longest-refused PR due: one PR a move, never one whose ask is in flight", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  for (const n of [41, 42, 43]) expect(await feed(h, event("pull_request.opened", { number: n, head: "h1" }, { author: "aidenhq" }))).toEqual([merge(n, "h1")]);
  for (const n of [42, 43]) await outcome(h, "pr_merge", { repo: REPO, number: n, head: "h1" }, "failed", "failed: the vendor refused the write: 405 Required status check \"ci-required\" is expected.");
  await rows(h, "update mod_ship.adoptions set refused_at = refused_at - interval '1 second' where number = 42");
  expect(calls(await tick(h), "pr_merge")).toEqual([]);
  await said(h, `merge:${REPO.toLowerCase()}#41@h1`, "pr_merge", "delivered");
  expect(calls(await feed(h, event("push", { ref: "refs/heads/main" })), "pr_merge")).toEqual([{ repo: REPO, number: 42, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  // 42's ask is in flight: the next move skips it and takes 43.
  expect(calls(await feed(h, event("push", { ref: "refs/heads/main" })), "pr_merge")).toEqual([{ repo: REPO, number: 43, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
});

test("a retargeted PR waits for a fix at work instead of updating its branch under it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ retarget: true });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 35, label: "ship", actor: "maya" })), "pr_retarget")).toHaveLength(1);
  // A fix is at work on the branch: the retarget's update must not move the head out from under it.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, task, kinds) values ('ship:fix:acme/api#35:h1:g1:review', 'acme/api', 35, 'h1', 1, 't35', '{review}')");
  await h.facts({ head: "h1", retarget: false });
  const out = await feed(h, event("pull_request.edited", { number: 35 }));
  expect(calls(out, "pr_update_branch")).toEqual([]);
  expect(calls(out, "pr_merge")).toEqual([]);
});

test("a fix at work holds the branch update as well as the merge", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const out = await feed(h, event("pull_request.labeled", { number: 30, label: "ship", actor: "maya" }));
  expect(tasks(out)).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#30:h1:g1:review`] })]);
  await taskEvent(h, "task.created", "t30", [`ship:fix:${REPO}#30:h1:g1:review`]);
  await h.facts({ head: "h2", behind: true });
  const behind = await feed(h, event("pull_request.synchronize", { number: 30 }));
  expect(calls(behind, "pr_update_branch")).toEqual([]);
  expect(calls(behind, "pr_merge")).toEqual([]);
});

test("work that arrives at a merge-verdict hold's head is still fixed, without a new hand-off", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", mergeFail: "changes are requested" });
  expect(without(await feed(h, event("pull_request.opened", { number: 29, head: "h1" }, { author: "aidenhq" })), "pr_note")).toEqual([]);
  expect(await waitRow(h, 29)).toMatchObject({ wait_code: "verdict_fail" });
  // A reviewer's actionable comment lands at the same head while the rule still refuses: the recheck files the fix.
  await h.facts({ task: "t1", mergeFail: "changes are requested", member_comments: 1 });
  await dueNow(h, 29);
  const fixed = await tick(h);
  expect(tasks(fixed)).toEqual([expect.objectContaining({ agent: "engineer", title: expect.stringContaining("fix review"), markers: [`ship:fix:${REPO}#29:h1:g1:review`] })]);
});

test("a conflict that arrives while a merge verdict refuses still starts Ship's repair", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t1", mergeFail: "changes are requested" });
  await feed(h, event("pull_request.opened", { number: 30, head: "h1" }, { author: "aidenhq" }));
  expect(await waitRow(h, 30)).toMatchObject({ wait_code: "verdict_fail" });
  // A base-branch merge makes the PR conflict without moving its head: the recheck starts the repair.
  await h.facts({ task: "t1", mergeFail: "changes are requested", dirty: true });
  await dueNow(h, 30);
  await tick(h);
  expect(h.checks.runs).toHaveLength(1);
  expect(await waitRow(h, 30)).toMatchObject({ state: "active", wait_code: "repair" });
});

test("after a person approved, Ship makes no optional update from the base; unapproved it asks once; a required one still goes", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { rebase: "behind" } } });
  await h.facts({ approved: true });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 70, label: "ship", actor: "maya" })), "pr_update_branch")).toEqual([]);
  await h.facts({ approved: false });
  expect(calls(await feed(h, event("check_run.completed", { head: "h1", prs: [70] })), "pr_update_branch")).toEqual([expect.objectContaining({ repo: REPO, number: 70 })]);
  await h.facts({ approved: true, behind: true, head: "h2" });
  expect(calls(await feed(h, event("pull_request.synchronize", { number: 70, head: "h2" })), "pr_update_branch")).toEqual([expect.objectContaining({ repo: REPO, number: 70, head: "h2" })]);
});

test("review findings are never capped: a fix that keeps pushing nothing is asked again after each backoff, under the tightest caps", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { rounds: 1, wakes_per_head: 1, ci_rounds: 1 } } } });
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#97:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 97, label: "ship", actor: "maya" })))).toHaveLength(1);
  for (const n of [1, 2, 3, 4]) {
    const mine = n === 1 ? marker : `${marker}:r${n}`;
    await taskEvent(h, "task.created", `t97-${n}`, [mine]);
    await taskEvent(h, "task.done", `t97-${n}`);
    expect(await waitRow(h, 97)).toMatchObject({ wait_code: "fix_backoff" });
    await h.db.owner.pool.query("update mod_ship.fixes set ended_at = now() - interval '3 hours' where number = 97");
    await dueNow(h, 97);
    expect(tasks(await tick(h))).toEqual([expect.objectContaining({ markers: [`${marker}:r${n + 1}`] })]);
  }
  expect((await waitRow(h, 97))?.wait_code).not.toBe("capped");
});

test("a code-owner request on a merge state GitHub has not worked out waits for a person, never posting the App's approval", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // UNKNOWN + a code-owner request: the review rule is not confirmed, so a tier with `approve: on` must not send the App's approval.
  await h.facts({ needsApproval: true, appMayApprove: false, tier: "trivial", reviewRequested: true });
  const first = await feed(h, event("pull_request.labeled", { number: 52, label: "ship", actor: "maya" }));
  expect(calls(first, "pr_approve")).toEqual([]);
  expect(await waitRow(h, 52)).toMatchObject({ state: "active", wait_code: "approval" });
  // GitHub confirmed the rule (BLOCKED): the App's approval goes at the same head.
  await h.facts({ needsApproval: true, tier: "trivial", head: "h1", reviewRequested: true });
  expect(without(await feed(h, event("status", { head: "h1", prs: [52] })), "pr_note")).toEqual([approval(52, "h1")]);
});

test("Ship loads and merges with no approval-carry module installed", async () => {
  h = await fresh("bare");
  await h.setting("ship", ship);
  await h.facts({ approved: true });
  expect(without(await feed(h, event("pull_request.labeled", { number: 77, label: "ship", actor: "maya" })), "pr_note")).toEqual([merge(77, "h1")]);
}, 60_000);


test("the owner is told once a head, only of a fleet PR still waiting on their approval after 15 minutes", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const told = (out: Out[]) => out.filter((e) => e.kind === "notify").map((e) => e.notice);
  const waited = async (n: number, minutes: number) => {
    await h.db.owner.pool.query("update mod_ship.adoptions set wait_since = wait_since - $2 * interval '1 minute' where number = $1", [n, minutes]);
    await dueNow(h, n);
    return told(await tick(h));
  };
  const fleet = { needsApproval: true, tier: "standard", task: "7d1c2f9e-3b2a-4c1d-9e8f-0a1b2c3d4e5f" } as const;
  const opened = (number: number) => event("pull_request.opened", { number, head: "h1" }, { author: "aidenhq" });

  // Merged inside the grace: nothing is ever sent. The round is brought forward to the grace's end, not left to the recheck.
  await h.facts(fleet);
  expect(told(await feed(h, opened(90)))).toEqual([]);
  expect(await dueIn(h, 90)).toBeLessThanOrEqual(15 * 60);
  expect(await waited(90, 10)).toEqual([]);
  expect(await dueIn(h, 90)).toBeLessThanOrEqual(5 * 60);
  await h.facts({ ...fleet, state: "merged" });
  expect(await waited(90, 6)).toEqual([]);

  // An hour on another of a person's waits (the stop label) counts for nothing.
  await h.facts({ ...fleet, labels: ["ship:stop"] });
  await feed(h, opened(91));
  expect((await waitRow(h, 91))?.wait_code).toBe("stopped");
  expect(await waited(91, 60)).toEqual([]);
  await h.facts(fleet);
  expect(told(await feed(h, event("status", { head: "h1", prs: [91] })))).toEqual([]);
  expect(await waited(91, 14)).toEqual([]);
  // Plain words and what to do: Ship's own wording (the tier, its settings) stays on its page.
  expect(await waited(91, 2)).toEqual([expect.objectContaining({ kind: "decision", text: `${REPO}#91 needs an approving review before it can merge. Approve it on GitHub, or ask another reviewer if GitHub won't let you: https://github.com/${REPO}/pull/91` })]);
  expect(String((await waitRow(h, 91))?.wait_why)).toContain("approve is observe");
  expect(await waited(91, 30)).toEqual([]);
  // A new head has its own grace.
  await h.facts({ ...fleet, head: "h2" });
  expect(told(await feed(h, event("check_run.completed", { head: "h2", prs: [91] })))).toEqual([]);
  expect(await waited(91, 16)).toHaveLength(1);

  // A person's PR handed to Ship: its review is the team's ordinary one.
  await h.facts({ needsApproval: true, tier: "standard" });
  await feed(h, event("pull_request.labeled", { number: 92, label: "ship", actor: "maya" }));
  expect(await waited(92, 16)).toEqual([]);
});

// A publish GitHub refused on a repository rule (a signed-commits rule, a protected branch) can never land from the
// Engineer, so Ship holds the PR for a person with GitHub's reason at that head instead of re-filing the fix five times.
test("a fix whose publish GitHub refused on a repository rule holds the PR for a person with GitHub's reason, files no further fix, and a new head clears it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const why = "remote: error: GH013: Repository rule violations found. Commits must have verified signatures.";
  await h.facts({ review: { passed: false, open_findings: 1 } });
  const marker = `ship:fix:${REPO}#172:h1:g1:review`;
  const first = await feed(h, event("pull_request.labeled", { number: 172, label: "ship", actor: "maya" }));
  expect(tasks(first)).toEqual([expect.objectContaining({ title: expect.stringContaining("fix review"), markers: [marker] })]);
  await taskEvent(h, "task.created", "t172", [marker]);
  await taskEvent(h, "attempt.started", "t172");
  await taskEventWith(h, "code.publish_refused", "t172", { repo: REPO, branch: "agent/1/x", head: "h2", before: "h1", code: "signed_commits", reason: why });
  const held = await taskEvent(h, "task.done", "t172");
  expect(tasks(held)).toEqual([]);
  expect(await waitRow(h, 172)).toMatchObject({ state: "active", wait_code: "publish_refused", wait_why: expect.stringContaining(why) });
  // A member's PR is assigned to its author once at this head.
  expect(calls(held, "pr_assign")).toEqual([{ repo: REPO, number: 172, login: "zed" }]);
  // The hold is derived again each round at this head: no further fix, and nothing told twice.
  await dueNow(h, 172);
  const again = await tick(h);
  expect(tasks(again)).toEqual([]);
  expect(calls(again, "pr_assign")).toEqual([]);
  expect(await waitRow(h, 172)).toMatchObject({ wait_code: "publish_refused", wait_why: expect.stringContaining(why) });
  // A new head (a person's signed commit) clears the hold, and the PR resumes normally.
  await h.facts({ head: "2".repeat(40), review: { passed: true, open_findings: 0 } });
  const resumed = await feed(h, event("pull_request.synchronize", { number: 172, head: "2".repeat(40) }));
  expect(resumed).toEqual(expect.arrayContaining([merge(172, "2".repeat(40))]));
});

test("a repository-rule publish refusal holds every fix kind, not only review findings", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  const why = "remote: error: GH013: Repository rule violations found. Repository requires signed commits.";
  // A CI fix.
  await h.facts({ checks: { state: "red", failing: 1 } });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 173, label: "ship", actor: "maya" })), "pr_rerun")).toHaveLength(1);
  await pastGrace(h);
  const ci = tasks(await feed(h, event("check_run.completed", { head: "h1", prs: [173] })));
  expect(ci).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#173:h1:g1:ci`] })]);
  await taskEvent(h, "task.created", "t173", [`ship:fix:${REPO}#173:h1:g1:ci`]);
  await taskEvent(h, "attempt.started", "t173");
  await taskEventWith(h, "code.publish_refused", "t173", { repo: REPO, branch: "agent/1/x", head: "h2", before: "h1", code: "signed_commits", reason: why });
  const ciEnded = await taskEvent(h, "task.done", "t173");
  expect(tasks(ciEnded)).toEqual([]);
  expect(await waitRow(h, 173)).toMatchObject({ wait_code: "publish_refused", wait_why: expect.stringContaining(why) });
  // A conflict fix.
  const BASE = "a".repeat(40), MERGE = "b".repeat(40);
  await h.facts({ dirty: true, changes: { base: BASE, merge_base: MERGE, head: "h1", files: [{ path: "src/a.ts", status: "modified" }] } });
  const conflict = tasks(await throughRepair(h, event("pull_request.labeled", { number: 174, label: "ship", actor: "maya" })));
  expect(conflict).toEqual([expect.objectContaining({ title: expect.stringContaining("fix conflicts") })]);
  const marker = String((conflict[0]?.markers as string[])[0]);
  await taskEvent(h, "task.created", "t174", [marker]);
  await taskEvent(h, "attempt.started", "t174");
  await taskEventWith(h, "code.publish_refused", "t174", { repo: REPO, branch: "agent/1/x", head: "h2", before: "h1", code: "signed_commits", reason: why });
  const conflictEnded = await taskEvent(h, "task.done", "t174");
  expect(tasks(conflictEnded)).toEqual([]);
  expect(await waitRow(h, 174)).toMatchObject({ wait_code: "publish_refused", wait_why: expect.stringContaining(why) });
});

test("a fix that ends with nothing pushed and no repository-rule refusal (a branch move or transient failure) still retries after its backoff", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 2 } });
  const marker = `ship:fix:${REPO}#175:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 175, label: "ship", actor: "maya" })))).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t175", [marker]);
  await taskEvent(h, "attempt.started", "t175");
  const ended = await taskEvent(h, "task.done", "t175");
  expect(tasks(ended)).toEqual([]);
  expect(await waitRow(h, 175)).toMatchObject({ wait_code: "fix_backoff" });
  // Once the backoff passes, the fix is filed again as before.
  await h.db.owner.pool.query("update mod_ship.fixes set ended_at = now() - interval '3 hours' where number = 175");
  await dueNow(h, 175);
  expect(tasks(await tick(h))).toEqual([expect.objectContaining({ title: expect.stringContaining("fix review"), markers: [`ship:fix:${REPO}#175:h1:g1:review:r2`] })]);
});

test("a refusal that reaches Ship for an earlier head never holds a newer head", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 2 } });
  const marker = `ship:fix:${REPO}#177:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 177, label: "ship", actor: "maya" })))).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t177", [marker]);
  await taskEvent(h, "attempt.started", "t177");
  // Someone pushes a new head before the refusal reaches Ship: the old fix ends and the new head asks its own fix.
  await h.facts({ head: "h2", review: { passed: false, open_findings: 2 } });
  await feed(h, event("pull_request.synchronize", { number: 177, head: "h2" }));
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '3 minutes' where number = 177");
  await dueNow(h, 177);
  expect(tasks(await tick(h))).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#177:h2:g1:review`] })]);
  // The old fix's refusal arrives late: it is recorded on the old head's row and never holds the new head.
  await taskEventWith(h, "code.publish_refused", "t177", { repo: REPO, branch: "agent/1/x", head: "h3", before: "h1", code: "signed_commits", reason: "GH013 signed commits" });
  expect(await rows(h, "select refused_code, refused_head from mod_ship.fixes where task = 't177'")).toEqual([{ refused_code: "signed_commits", refused_head: "h3" }]);
  expect(await waitRow(h, 177)).toMatchObject({ state: "active", wait_code: "fix_queued" });
});

test("a refusal after a base merge holds the head the retained fix ran at", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 2 } });
  const marker = `ship:fix:${REPO}#178:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 178, label: "ship", actor: "maya" })))).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t178", [marker]);
  await taskEvent(h, "attempt.started", "t178");
  // GitHub's "Update branch" brings the base into h1 as h2 while the fix is at work: the fix is kept.
  await h.facts({ head: "h2", mergesOnly: true, review: { passed: false, open_findings: 2 } });
  await feed(h, event("pull_request.synchronize", { number: 178, head: "h2" }));
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '3 minutes' where number = 178");
  await dueNow(h, 178);
  await tick(h);
  expect(await rows(h, "select run, moved_to from mod_ship.fixes where number = 178")).toEqual([{ run: "working", moved_to: "h2" }]);
  // Its publish on the new head is refused by the repository rule: the fix ends, and the new head is held.
  await taskEventWith(h, "code.publish_refused", "t178", { repo: REPO, branch: "agent/1/x", head: "h3", before: "h2", code: "signed_commits", reason: "GH013 signed commits" });
  const ended = await taskEvent(h, "task.done", "t178");
  expect(tasks(ended)).toEqual([]);
  expect(await waitRow(h, 178)).toMatchObject({ wait_code: "publish_refused", wait_why: expect.stringContaining("GH013 signed commits") });
});

test("a refusal after an earlier push on the same fix still holds the head it was based on", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 2 } });
  const marker = `ship:fix:${REPO}#179:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 179, label: "ship", actor: "maya" })))).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t179", [marker]);
  await taskEvent(h, "attempt.started", "t179");
  // The fix pushes h2, then the same task's next publish (based on h2) is refused by the repository rule.
  await taskEventWith(h, "code.pushed", "t179", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2", review: { passed: false, open_findings: 2 } });
  await feed(h, event("pull_request.synchronize", { number: 179, head: "h2" }));
  await taskEventWith(h, "code.publish_refused", "t179", { repo: REPO, branch: "agent/1/x", head: "h3", before: "h2", code: "signed_commits", reason: "GH013 signed commits" });
  const ended = await taskEvent(h, "task.done", "t179");
  expect(tasks(ended)).toEqual([]);
  expect(await waitRow(h, 179)).toMatchObject({ wait_code: "publish_refused", wait_why: expect.stringContaining("GH013 signed commits") });
});

test("a repository-rule publish refusal holds a conflicted PR without starting conflict repair", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ review: { passed: false, open_findings: 2 } });
  const marker = `ship:fix:${REPO}#180:h1:g1:review`;
  expect(tasks(await feed(h, event("pull_request.labeled", { number: 180, label: "ship", actor: "maya" })))).toEqual([expect.objectContaining({ markers: [marker] })]);
  await taskEvent(h, "task.created", "t180", [marker]);
  await taskEvent(h, "attempt.started", "t180");
  await taskEventWith(h, "code.publish_refused", "t180", { repo: REPO, branch: "agent/1/x", head: "h2", before: "h1", code: "signed_commits", reason: "GH013 signed commits" });
  await taskEvent(h, "task.done", "t180");
  expect(await waitRow(h, 180)).toMatchObject({ wait_code: "publish_refused" });
  // The same head becomes conflicted: Ship holds it for a person instead of starting a repair check or a repair push.
  await h.facts({
    dirty: true,
    changes: { base: "a".repeat(40), merge_base: "b".repeat(40), head: "h1", files: [{ path: "src/a.ts", status: "modified" }] },
    review: { passed: false, open_findings: 2 },
  });
  const held = await feed(h, event("status", { head: "h1", prs: [180] }));
  expect(h.checks.runs).toEqual([]);
  expect(calls(held, "pr_apply_repair")).toEqual([]);
  expect(tasks(held)).toEqual([]);
  expect(await waitRow(h, 180)).toMatchObject({ wait_code: "publish_refused", wait_why: expect.stringContaining("GH013 signed commits") });
});
