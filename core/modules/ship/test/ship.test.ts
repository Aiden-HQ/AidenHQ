import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest, z } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { conventionalTitle } from "../src/round.ts";
import { effective } from "../src/settings.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { handled, resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// One world for the file, with the approval-carry stand-in installed (a journey that never touches it is unaffected), reset before each
// journey; journeys use their own PR numbers. The one journey that needs the module absent boots its own world, last.
const fresh = sharedWorld<ShipWorld, [bare?: "bare"]>((bare?: "bare") => shipWorld({ carry: !bare }), resetShipWorld, { key: (bare?: "bare") => bare ?? "" });
let h: ShipWorld;

let pos = 100;
const REPO = "acme/api";
type Out = Record<string, unknown>;
const event = (kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ position: String(pos++), source: "github", kind, actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data, ...extra } });
const op = async (x: ShipWorld, name: string, input: unknown): Promise<unknown> => {
  if (name.startsWith("subscriber:")) return handled(x, name, input);
  const r = await x.host.workers.invoke("ship", name, input, 20_000, {});
  if (!("ok" in r)) throw new Error(`${name}: ${r.why}`);
  return r.value;
};
const feedRaw = async (x: ShipWorld, ...events: unknown[]) => (await op(x, "subscriber:ship.on_github", { events })) as Out[];
// The kernel's word that each status note a round sent was posted: most tests read Ship's rounds, not its delivery.
const delivered = async (x: ShipWorld, out: Out[]) => {
  for (const e of out) if (e.kind === "call" && typeof e.ref === "string" && e.ref.startsWith("note:")) await said(x, e.ref, "pr_note", "delivered");
  return out;
};
const feed = async (x: ShipWorld, ...events: unknown[]) => delivered(x, await feedRaw(x, ...events));
// The feed's `github.pr_state` (its snapshot of every open PR of the repo) as Ship's state-only subscription is handed it.
const entry = (number: number, head: string, o: Record<string, unknown> = {}) => ({ number, head, base_ref: "main", draft: false, fork: false, author: "dev", author_kind: "owner", labels: [], reviews: "", checks: { state: "pending", failed: [] }, statuses: {}, ...o });
const snapshot = async (x: ShipWorld, prs: unknown[], o: { reason?: string; tip?: string; position?: number } = {}) =>
  delivered(x, (await op(x, "subscriber:ship.on_state", { events: [{ position: String(o.position ?? pos++), source: "github", kind: "github.pr_state", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { v: 1, reason: o.reason ?? "change", fingerprint: "f", at: new Date().toISOString(), default_branch: "main", default_tip: o.tip ?? "b1", prs } } }] })) as Out[]);
const taskEvent = async (x: ShipWorld, kind: string, taskId: string, markers: string[] = []) => (await op(x, "subscriber:ship.on_task", { events: [{ position: String(pos++), kind, taskId, body: { number: 5, markers } }] })) as Out[];
// A lifecycle event as the kernel sends it: `task.reopened` carries no body at all.
const taskEventWith = async (x: ShipWorld, kind: string, taskId: string, body: unknown) => (await op(x, "subscriber:ship.on_task", { events: [{ position: String(pos++), kind, taskId, body }] })) as Out[];
const tick = async (x: ShipWorld) => (await op(x, "subscriber:ship.on_ship", { events: [{ position: String(pos++), source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] })) as Out[];
// Ship's conflict repair, played through the test world's checks: the event starts it, and its check ends with conflicts no
// generator rewrites, so the Engineer's conflicts fix follows (both passes' effects, together).
const RUNNING = { state: "running", result: null, receipt: null };
const LEFTOVERS = { state: "exited", result: { result: JSON.stringify({ leftovers: ["src/a.ts"] }) }, receipt: { check: "x" } };
const checkFinished = async (x: ShipWorld) => (await op(x, "subscriber:ship.on_task", { events: [{ position: String(pos++), kind: "check.finished", body: { sandbox: `chk_${x.checks.runs.length}` } }] })) as Out[];
const throughRepair = async (x: ShipWorld, ...events: unknown[]) => {
  const first = await feed(x, ...events);
  x.checks.view = LEFTOVERS;
  const then = await checkFinished(x);
  x.checks.view = RUNNING;
  return [...first, ...then];
};
const rows = async (x: ShipWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;
// What a PR waits on, as its round stored it (round.ts `WAITS`): every wait is derived again each round, none is a stored hold.
const waitRow = async (x: ShipWorld, n?: number) => (await rows(x, `select state, wait_code, wait_why from mod_ship.adoptions${n === undefined ? "" : ` where number = ${n}`}`))[0];
// A PR's round made due now, as its own deadline passing would.
const dueNow = (x: ShipWorld, n: number) => x.db.owner.pool.query("update mod_ship.adoptions set next_at = now() where number = $1", [n]);
const ship = { defaults: "cautious", repos: { [REPO]: "cautious" } };
// Ship's health once GitHub's merge refusals ended: the kernel took its ok and dropped the row, or (a kernel that does not take an
// ok's evidence yet) refused the ok, leaving the row while Ship's own record shows nothing is left to report.
const recovered = async (x: ShipWorld) => {
  if ((await rows(x, "select detail from core.module_health where module = 'ship'"))[0] === undefined) return true;
  const left = (await rows(x, "select count(*)::int as n from mod_ship.adoptions where refused is not null and state = 'active'"))[0]?.n;
  return left === 0;
};
const calls = (out: Out[], tool: string) => out.filter((e) => e.kind === "call" && e.tool === tool).map((e) => e.args as Out);
const tasks = (out: Out[]) => out.filter((e) => e.kind === "create_task");
const without = (out: Out[], ...tools: string[]) => out.filter((e) => !(e.kind === "call" && tools.includes(String(e.tool))));
// Ship's own merge at one head: the code host's gated write, as a call effect.
const merge = (n: number, head: string) => expect.objectContaining({ kind: "call", connection: "github", tool: "pr_merge", args: { repo: REPO, number: n, head, ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }, ref: `merge:${REPO.toLowerCase()}#${n}@${head}` });
// The re-run asked at a head, moved past its grace so the head's red is judged again.
const pastGrace = (x: ShipWorld) => x.db.owner.pool.query("update mod_ship.asks set at = now() - interval '4 minutes' where kind = 'rerun'");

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

test("a red required check on pr_state's second page is still a CI failure", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // pr_state pages a head's checks: the page Ship reads first is green, and the red required one is on the next page.
  await h.facts({ checksPages: [[{ name: "ci", status: "success", required: true }], [{ name: "ci-late", status: "failure", required: true }]] });
  const out = await feed(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  expect(calls(out, "pr_rerun")).toEqual([{ repo: REPO, number: 7, head: "h1" }]);
  expect(tasks(out)).toEqual([]);
}, 60_000);

test("a cut check rollup asks for no CI work, however red its first page looks", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // The merge rule refuses a cut rollup, so Ship must too: the failed run on the first page may have a green re-run past it.
  await h.facts({ checks: { state: "red", failing: 1 }, checksCut: true });
  const out = await feed(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  expect(calls(out, "pr_rerun")).toEqual([]);
  expect(tasks(out)).toEqual([]);
}, 60_000);

test("check pages at two heads are never joined: a moving head leaves the checks unread", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // The first page is red, but a push lands before the second: judging the first head's red would ask a fix for a stale run.
  await h.facts({ checksPages: [[{ name: "ci", status: "failure", required: true }], [{ name: "job", status: "success", required: true }]], checksPagesMove: true });
  const out = await feed(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  expect(calls(out, "pr_rerun")).toEqual([]);
  expect(tasks(out)).toEqual([]);
}, 60_000);

test("a cut check page after the first leaves the checks unread, so a red one on it asks no CI work", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // Page 1 is green; page 2 answers cut and carries a red run that a re-run past the cut may already have replaced.
  await h.facts({ checksPages: [[{ name: "ci", status: "success", required: true }], [{ name: "job", status: "failure", required: true }]], checksCutAt: 1 });
  const out = await feed(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  expect(calls(out, "pr_rerun")).toEqual([]);
  expect(tasks(out)).toEqual([]);
}, 60_000);

test("a check cursor that comes back unchanged ends the walk as unread, never as a green head", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // The first page is red and the second answers the same cursor: the rest of the list was never read, so no CI fix is asked.
  await h.facts({ checksPages: [[{ name: "ci", status: "failure", required: true }], [{ name: "job", status: "failure", required: true }]], checksStuck: true });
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
  expect(await rows(h, "select number, state, via, handed_by, task from mod_ship.adoptions where number = 45")).toEqual([{ number: 45, state: "active", via: "task", handed_by: null, task: null }]);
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
  // The fleet's org is the github module's setting: its repositories are Ship's (legacy's `SHIP_FLEET_ORG`).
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
  // A fix the legacy import carried over keeps nothing waiting: its task may have closed before the import.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, task) values ('ship:fix:acme/api#21:old:g1:review', 'acme/api', 21, 'old', 1, 'legacy-task')");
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
  expect((await rows(h, "select ended from mod_ship.fixes where task = 't27'"))[0]).toEqual({ ended: false });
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

test("an imported fix row does not wait at this head, and a new fix re-files it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // The import cannot know the task's status: its row is not Ship-filed, so it must not park the PR.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, task) values ('ship:fix:acme/api#31:h1:g1:review', 'acme/api', 31, 'h1', 1, 'legacy-task')");
  await h.facts({ holds: "pass", review: { passed: false, open_findings: 1 }, threads: [{ id: "T1", comment: 101 }] });
  const out = await feed(h, event("pull_request.labeled", { number: 31, label: "ship", actor: "maya" }));
  expect(tasks(out)).toEqual([expect.objectContaining({ markers: [`ship:fix:${REPO}#31:h1:g1:review`] })]);
  expect((await rows(h, "select filed, task, ended, threads from mod_ship.fixes where number = 31"))[0]).toEqual({ filed: true, task: null, ended: false, threads: [101] });
});

test("an imported fix task at work can still push to its PR", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // The import carries the task that was asked at this head; it is still at work, so its push must land.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, task) values ('ship:fix:acme/api#38:h1:g1:review', 'acme/api', 38, 'h1', 1, 'legacy-task')");
  await h.facts({ review: { passed: true, open_findings: 0 } });
  await feed(h, event("pull_request.labeled", { number: 38, label: "ship", actor: "maya" }));
  expect(await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "legacy-task" })).toMatchObject({ ship: { filedOn: ["legacy-task"] } });
});

test("an imported row from an earlier hand-off never takes the opener's push", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  // The import cannot know its task ended: a row from the old hand-off must not outlive it.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, task) values ('ship:fix:acme/api#39:h1:g1:review', 'acme/api', 39, 'h1', 1, 'legacy-task')");
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  await feed(h, event("pull_request.opened", { number: 39, head: "h1" }, { author: "aidenhq" }));
  await feed(h, event("issue_comment.created", { number: 39, pr: true }, { author: "maya", text: "/ship" }));
  expect((await rows(h, "select generation from mod_ship.adoptions where number = 39"))[0]).toEqual({ generation: 2 });
  expect(await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1" })).toMatchObject({ ship: { filedOn: ["t1"] } });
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
  expect((await rows(h, "select ended from mod_ship.fixes where task = 't32a'"))[0]).toEqual({ ended: true });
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
  expect((await rows(h, "select ended from mod_ship.fixes where task = 't37a'"))[0]).toEqual({ ended: true });
  // Linked, the newer task is the only one the gate admits.
  await taskEvent(h, "task.created", "t37b", [`ship:fix:${REPO}#37:h2:g1:review`]);
  expect(await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t37a" })).toMatchObject({ ship: { filedOn: ["t37b"] } });
});

test("a retargeted PR waits for a fix at work instead of updating its branch under it", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ retarget: true });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 35, label: "ship", actor: "maya" })), "pr_retarget")).toHaveLength(1);
  // A fix is at work on the branch: the retarget's update must not move the head out from under it.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, filed, task) values ('ship:fix:acme/api#35:h1:g1:review', 'acme/api', 35, 'h1', 1, true, 't35')");
  await h.facts({ head: "h1", retarget: false });
  const out = await feed(h, event("pull_request.edited", { number: 35 }));
  expect(calls(out, "pr_update_branch")).toEqual([]);
  expect(calls(out, "pr_merge")).toEqual([]);
});

test("a Dependabot bump row is filed, so its task keeps the PR busy after the task link arrives", async () => {
  h = await fresh();
  const repo = "acme/api";
  await h.setting("ship", { defaults: "cautious", repos: { [repo]: { dependabot: "all" } } });
  await h.facts({ author: "dependabot[bot]", head: "h1" });
  const opened = await feed(h, event("pull_request.opened", { number: 27, head: "h1" }, { author: "dependabot[bot]", bot: true }));
  const marker = `ship:dependabot:${repo}#27`;
  expect(tasks(opened)).toEqual([expect.objectContaining({ markers: expect.arrayContaining([marker]) })]);
  expect((await rows(h, "select filed from mod_ship.fixes where number = 27"))[0]).toEqual({ filed: true });
  await taskEvent(h, "task.created", "t27", [marker]);
  // A red check at the next head does not file a fix while the bump task is still changing the branch.
  await h.facts({ author: "dependabot[bot]", head: "h2", checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.synchronize", { number: 27 }));
  await pastGrace(h);
  expect(tasks(await feed(h, event("check_run.completed", { head: "h2", prs: [27] })))).toEqual([]);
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
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, filed, at) values ('ship:fix:acme/api#29:h1:g1:ci', 'acme/api', 29, 'h1', 1, true, now() - interval '11 minutes')");
  await h.facts({ head: "h2" });
  const out = await feed(h, event("pull_request.labeled", { number: 29, label: "ship", actor: "maya" }));
  expect(calls(out, "pr_merge")).toEqual([{ repo: REPO, number: 29, head: "h2", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  expect(await rows(h, "select marker from mod_ship.fixes where number = 29")).toEqual([]);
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
  expect((await rows(h, "select next_at > now() + interval '4 minutes' as later from mod_ship.adoptions where number = 62"))[0]).toEqual({ later: true });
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
  const refused = await op(h, "subscriber:ship.on_ship", { events: [{ position: String(pos++), source: "ship", kind: "call.outcome", actor: { kind: "system" }, body: { position: "1", ref: `repair:${REPO}#63@h3`, connection: "github", tool: "pr_apply_repair", outcome: "failed", why: "the vendor refused the write: 422 Reference update failed" } }] }) as Out[];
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
  // A legacy import records a CI round with no task (its `:ci` count): no task could push under that row.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation) values ('ship:fix:acme/api#14:imported-1:g1:ci', 'acme/api', 14, 'imported-1', 1)");
  const pushes = await op(h as ShipWorld, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1" });
  expect(pushes).toMatchObject({ ship: { filedOn: ["t1"] } });
  // The PR closed without merging: its fix ends in code, and the opener's change has not landed, so it is not told to close.
  const ended = await feed(h, event("codehost.pr_changed", { number: 14, change: "closed" }));
  expect(ended).toContainEqual(expect.objectContaining({ kind: "close_marked", markers: ["ship:fix:acme/api#14:imported-1:g1:ci"] }));
  expect(ended.filter((x) => x.kind === "comment")).toEqual([expect.objectContaining({ task: "t1", body: expect.stringContaining("has not landed") })]);
  expect(ended.some((x) => String(x.body).includes("Close this task"))).toBe(false);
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
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, filed, task) values ('ship:fix:acme/api#15:h1:g1:review', 'acme/api', 15, 'h1', 1, true, 'fix15')");
  expect(await pushes()).toMatchObject({ ship: { filedOn: ["fix15"] } });
  // A filed fix that is still at work keeps the PR waiting even once the blocker clears: end it, as a re-run that went
  // green leaves nothing for it to push.
  await h.db.owner.pool.query("update mod_ship.fixes set ended = true where number = 15");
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

test("a stacked PR moves onto the default branch, then takes it in once; a behind PR is updated; a queued merge is a wait", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ retarget: true });
  const moved = await feed(h, event("pull_request.labeled", { number: 12, label: "ship", actor: "maya" }));
  expect(calls(moved, "pr_retarget")).toEqual([{ repo: REPO, number: 12 }]);
  await h.facts({});
  expect(calls(await feed(h, event("pull_request.edited", { number: 12 })), "pr_update_branch")).toEqual([{ repo: REPO, number: 12, head: "h1" }]);
  // Behind on a branch that requires up-to-date PRs: updated once per head, not merged.
  await h.facts({ head: "h2", behind: true, review: { passed: false, open_findings: 0 } });
  const behind = await feed(h, event("pull_request.synchronize", { number: 12 }));
  expect(calls(behind, "pr_update_branch")).toEqual([{ repo: REPO, number: 12, head: "h2" }]);
  expect(calls(await feed(h, event("status", { head: "h2", prs: [12] })), "pr_update_branch")).toEqual([]);
  // GitHub holding it in the merge queue: the code host says wait, so nothing is asked.
  await h.facts({ head: "h3", review: { passed: false, open_findings: 0 } });
  expect(without(await feed(h, event("pull_request.synchronize", { number: 12 })), "pr_note")).toEqual([]);
});

test("checks still running long after the head arrived are looked at for wedged jobs, once per head", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "pending", failing: 0 } });
  expect(calls(await feed(h, event("pull_request.labeled", { number: 51, label: "ship", actor: "maya" })), "pr_rerun")).toEqual([]);
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '21 minutes'");
  expect(calls(await feed(h, event("status", { head: "h1", prs: [51] })), "pr_rerun")).toEqual([{ repo: REPO, number: 51, head: "h1" }]);
  expect(calls(await feed(h, event("status", { head: "h1", prs: [51] })), "pr_rerun")).toEqual([]);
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
  expect(conventionalTitle("Add export")).toBe("chore: Add export");
  expect(conventionalTitle("feat(api): add export")).toBeUndefined();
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
  await h.db.owner.pool.query("update mod_ship.adoptions set merge_asked_at = now() - interval '11 minutes', next_at = now()");
  expect(calls(await tick(h), "pr_merge")).toEqual([{ repo: REPO, number: 22, head: "h1", ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }]);
  // The second ask waits twice as long; then it is asked again, and so on (a merge that never lands is reported stuck, not held).
  await h.db.owner.pool.query("update mod_ship.adoptions set merge_asked_at = now() - interval '11 minutes', next_at = now()");
  expect(calls(await tick(h), "pr_merge")).toEqual([]);
  await h.db.owner.pool.query("update mod_ship.adoptions set merge_asked_at = now() - interval '21 minutes', next_at = now()");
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
  const next = async () => (await rows(h!, "select next_at from mod_ship.adoptions where number = 23"))[0]?.next_at;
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

test("a wait on a person's approval is read again when the snapshot shows its reviews changed, not only on its recheck", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "standard" });
  await feed(h, event("pull_request.labeled", { number: 43, label: "ship", actor: "maya" }));
  // A required-review rule can be lifted with no PR change at all: the wait keeps a recheck (30 minutes).
  expect(await rows(h, "select wait_code, next_at > now() + interval '29 minutes' as recheck from mod_ship.adoptions where number = 43")).toEqual([{ wait_code: "approval", recheck: true }]);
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

// The kernel's word on one of Ship's named writes.
const said = (x: ShipWorld, ref: string, tool: string, result: string, why = "") =>
  op(x, "subscriber:ship.on_ship", { events: [{ position: String(pos++), source: "ship", kind: "call.outcome", actor: { kind: "system" }, body: { position: "1", ref, connection: "github", tool, outcome: result, ...(why ? { why } : {}) } }] }) as Promise<Out[]>;
const outcome = (x: ShipWorld, tool: string, args: Out, result: string, why: string) =>
  op(x, "subscriber:ship.on_ship", { events: [{ position: String(pos++), source: "ship", kind: "call.outcome", actor: { kind: "system" }, body: { position: "1", ref: `merge:${String(args.repo).toLowerCase()}#${String(args.number)}@${String(args.head)}`, connection: "github", tool, outcome: result, why: why.replace(/^(failed|refused): /, "") } }] }) as Promise<Out[]>;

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
  expect((await rows(h, "select next_at between now() + interval '29 minutes' and now() + interval '31 minutes' as recheck from mod_ship.adoptions where number = 28"))[0]).toEqual({ recheck: true });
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
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '61 minutes', next_at = now() where number = 24");
  expect((await tick(h)).filter((e) => e.tool === "pr_merge")).toEqual([merge(24, "h1")]);
  // Refused again for another reason: the fleet hears GitHub's latest words; never held, so no cap is reached.
  for (let i = 0; i < 4; i++) {
    expect(await outcome(h, "pr_merge", { repo: REPO, number: 24, head: "h1" }, "failed", "failed: the vendor refused the write: 405 Required status check is expected")).toEqual([]);
    await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '61 minutes', next_at = now() where number = 24");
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
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '3 hours', next_at = now() where number = 24");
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
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '61 minutes', next_at = now() where number = 24");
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
  await rows(h, "update mod_ship.adoptions set refused_at = now() - interval '61 minutes', next_at = now() where number = 224");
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
  expect((await rows(h, "select next_at between now() + interval '9 minutes' and now() + interval '11 minutes' as due from mod_ship.adoptions"))[0]).toEqual({ due: true });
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

test("the tick nudges a quiet person's PR in fixed words, closes it bound to its head and quiet spell, and sweeps branches daily", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  // Waiting on its author: a red check.
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.opened", { number: 12 }, { author: "Zed" }));
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '8 days'");
  const first = await tick(h);
  expect(calls(first, "pr_note")).toEqual([{ repo: REPO, number: 12, marker: "aidenhq-ship-quiet", body: "This pull request has been quiet for 8 days. It will be closed in 7 more days unless there is new activity from @zed." }]);
  expect(calls(first, "branch_delete")).toEqual([{ repo: REPO, branch: "agent/1/done", tip: "d".repeat(40) }]);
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
  // The closing words follow only the code host's confirmed close.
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
  const closed = await feed(h, event("codehost.pr_changed", { number: 12, change: "closed" }));
  expect(calls(closed, "pr_note")).toEqual([{ repo: REPO, number: 12, marker: "aidenhq-ship-closed", body: expect.stringContaining("Closing") }]);
  // Paused, the tick does nothing.
  await h.setting("ship_paused", true);
  await h.db.owner.pool.query("update mod_ship.duties set at = now() - interval '1 day'");
  expect(await tick(h)).toEqual([]);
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
  const r = parseManifest(parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!r.ok) throw new Error(JSON.stringify(r));
  const m = r.manifest;
  expect(m.calls).toMatchObject({ as: "ship" });
  expect(m.calls?.code_review).toEqual(["code_review_run", "code_review_runs"]);
  expect(Object.keys(m.settings ?? {}).sort()).toEqual(["ship", "ship_fleet", "ship_paused"]);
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
  const r = parseManifest(parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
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
  expect(await call("ship_configure")).toEqual({ changes: [], _aidenhq: { settings_change: [] } });
});

test("ship_configure's owner-only forms: the owner's page proposes add, remove, edits and reset; an agent's check refuses add and remove and loosening, and pins what it tightens", async () => {
  h = await fresh();
  const x = h;
  await x.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { rounds: 5 } }, "acme/web": "cautious" } });
  // The owner's own page call (no attempt) only proposes, as one typed settings change.
  const page = async (args: unknown) => {
    const r = await x.host.workers.invoke("ship", "tool:ship.ship_configure", args, 20_000, { bound: { connection: "ship", account: "default" } });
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
  await h.db.owner.pool.query("update mod_ship.fixes set ended = true");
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
  expect(await rows(h, "select next_at > now() as rounded, wait_code from mod_ship.adoptions")).toEqual([{ rounded: true, wait_code: "checks_running" }]);
  expect(await rows(h, "select number, author, draft from mod_ship.watched order by number")).toEqual([
    { number: 70, author: "zed", draft: false },
    { number: 71, author: "ann", draft: true },
    { number: 73, author: "aidenhq", draft: false },
  ]);
  // The tick rounds the due adoption; a fleet task's PR read at the quiet duty leaves the watch.
  await h.facts({ task: "t9", checks: { state: "red", failing: 1 } });
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '20 days' where number = 73");
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() where number <> 73");
  await h.db.owner.pool.query("update mod_ship.adoptions set next_at = now()");
  await tick(h);
  expect(await rows(h, "select next_at > now() as rounded from mod_ship.adoptions")).toEqual([{ rounded: true }]);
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

// Approval carry-forward: Ship's side. The approval-carry module is a stand-in that answers the verdict reads and records the dismissal.
const dismiss = (n: number, head: string) => expect.objectContaining({ kind: "call", connection: "approval_carry", tool: "approval_carry_dismiss", args: { repo: REPO, number: n, head } });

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
  await h.db.owner.pool.query("update mod_ship.fixes set ended = true");
  expect(calls(await feed(h, event("pull_request_review_comment.created", { number: 76 })), "pr_resolve_thread")).toEqual([]);
  // Once the task ended with its push landed (the kernel's receipt), its threads are resolved.
  await h.db.owner.pool.query("update mod_ship.fixes set ended = false, at = now()");
  await h.db.owner.pool.query("update mod_ship.fixes set ended = true, pushed = 'h2'");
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
  await h.db.owner.pool.query("update mod_ship.fixes set ended = true, pushed = 'h4'");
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

// The App's approving review (legacy `github.approve`): asked at a head the branch rules need a review on, per the tier's `approve`.
const approval = (n: number, head: string) => expect.objectContaining({ kind: "call", connection: "github_approve", tool: "pr_approve", args: { repo: REPO, number: n, head, ask: expect.stringMatching(/^ship:/), stop_label: "ship:stop" }, ref: `approve:${REPO.toLowerCase()}#${n}@${head}` });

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

test("approve is per tier: observe and off leave the approval to a person, and the full preset turns it on for standard and sensitive", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, tier: "standard" });
  // A person's approval is all that is left: Ship asks GitHub for a relevant review itself, once at the head, and contacts nobody else.
  expect(without(await feed(h, event("pull_request.labeled", { number: 41, label: "ship", actor: "maya" })), "pr_note")).toEqual([expect.objectContaining({ tool: "pr_request_review", args: { repo: REPO, number: 41, head: "h1" }, ref: `review:${REPO}#41@h1` })]);
  await h.facts({ needsApproval: true, tier: "sensitive" });
  expect(without(await feed(h, event("status", { head: "h1", prs: [41] })), "pr_note")).toEqual([]);
  // No tier (a repo code review doesn't watch): nothing to approve on.
  await h.facts({ needsApproval: true, tier: null });
  expect(without(await feed(h, event("status", { head: "h1", prs: [41] })), "pr_note")).toEqual([]);
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "full" } });
  await h.facts({ needsApproval: true, tier: "sensitive" });
  expect(without(await feed(h, event("status", { head: "h1", prs: [41] })), "pr_note")).toEqual([approval(41, "h1")]);
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { by_tier: { sensitive: { approve: "off" } }, preset: "full" } } });
  await h.facts({ needsApproval: true, tier: "sensitive", head: "h3", reviewRequested: true });
  expect(without(await feed(h, event("status", { head: "h3", prs: [41] })), "pr_note")).toEqual([]);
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

test("a tier override changes that tier alone, and a repo's merge-only override keeps the defaults' approve for that tier", () => {
  // One tier's merge off leaves the skip tier and the unwatched rule as they were.
  const one = effective({ repos: { [REPO]: { by_tier: { sensitive: { merge: "off" } } } } }, REPO, []);
  expect(one?.by_tier).toMatchObject({ skip: { merge: "ready" }, trivial: { merge: "ready" }, sensitive: { merge: "off" } });
  expect(one?.unwatched).toEqual({ merge: "ready" });
  // The defaults turn trivial's approve off; a repo that only sets that tier's merge inherits it.
  const raw = { defaults: { by_tier: { trivial: { approve: "off" } } }, repos: { [REPO]: { by_tier: { trivial: { merge: "ready" } } } } };
  expect(effective(raw, REPO, [])?.by_tier.trivial).toEqual({ approve: "off", merge: "ready" });
});

test("the App's own approval on this head is not asked again: the rules need another reviewer's", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ needsApproval: true, appApproved: true, tier: "trivial" });
  // Nothing is approved again; a person's review is asked instead.
  expect(without(await feed(h, event("pull_request.labeled", { number: 46, label: "ship", actor: "maya" })), "pr_note").map((e) => e.tool)).toEqual(["pr_request_review"]);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]).toEqual({ state: "active" });
});

test("a batch of check events makes one round per adopted PR, at the PR as it is last, and no read for a PR Ship holds no row for", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "pending", failing: 0 } });
  for (const n of [7, 8, 9]) await feed(h, event("pull_request.labeled", { number: n, label: "ship", actor: "maya" }));
  // The PRs go green before the batch, so each one's round asks for its merge.
  await h.facts({ checks: { state: "green", failing: 0 } });
  const before = (await h.asked()).length;
  // 300 check events at one instant across three adopted PRs and one nobody handed over.
  const batch = Array.from({ length: 300 }, (_, i) => event("check_run.completed", { head: "h1", prs: [[7, 8, 9][i % 3]!, ...(i % 50 === 0 ? [99] : [])] }));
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

test("Ship loads and merges with no approval-carry module installed", async () => {
  h = await fresh("bare");
  await h.setting("ship", ship);
  await h.facts({ approved: true });
  expect(without(await feed(h, event("pull_request.labeled", { number: 77, label: "ship", actor: "maya" })), "pr_note")).toEqual([merge(77, "h1")]);
}, 60_000);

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
  expect((await rows(h, "select pushed, ended from mod_ship.fixes where task = 't95'"))[0]).toEqual({ pushed: "h2", ended: false });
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
  expect((await rows(h, "select next_at <= now() + interval '1 hour' as bounded from mod_ship.adoptions where number = 96"))[0]).toEqual({ bounded: true });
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
  const unarmed = { position: String(pos++), kind: "task.unarmed", taskId: "t130", body: { module: "ship", agent: "a1", number: 5, item: "i1" } };
  const asked = (await op(h, "subscriber:ship.on_task", { events: [unarmed] })) as Out[];
  expect(asked).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], unarmed_item: "i1", body: expect.stringContaining("nothing left to carry it on") })]));
  expect(await rows(h, "select ended, working, unarmed_item from mod_ship.fixes where number = 130")).toEqual([{ ended: false, working: false, unarmed_item: "i1" }]);
  expect(await waitRow(h, 130)).toMatchObject({ wait_code: "fix_settling" });
  // The kernel's lock let the close through: its cancellation ends the fix, and the PR backs off to ask again.
  await taskEvent(h, "task.cancelled", "t130");
  expect(await rows(h, "select ended, working from mod_ship.fixes where number = 130")).toEqual([{ ended: true, working: false }]);
  expect(await waitRow(h, 130)).toMatchObject({ wait_code: "fix_backoff" });
  // A re-delivery and the same word again at a new position end nothing more.
  for (const again of [unarmed, { ...unarmed, position: String(pos++) }]) {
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
  const before = await rows(h, "select marker, ended, working, at from mod_ship.fixes order by marker");
  expect(await taskEventWith(h, "task.unarmed", "t-other", { module: "ship", agent: "a1", number: 9, item: "i9" })).toEqual([]);
  expect(await rows(h, "select marker, ended, working, at from mod_ship.fixes order by marker")).toEqual(before);
  // A fix that pushed: the round's own path closes it (after its intent check) and goes on at the new head.
  await taskEvent(h, "attempt.started", "t131");
  await taskEventWith(h, "code.pushed", "t131", { repo: REPO, branch: "agent/1/x", head: "h2" });
  await h.facts({ head: "h2" });
  await taskEvent(h, "attempt.done", "t131");
  // The run's end already closed it as landed; the kernel's word after it finds nothing open.
  expect((await rows(h, "select ended from mod_ship.fixes where task = 't131'"))[0]).toEqual({ ended: true });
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
  expect(await rows(h, "select ended, unarmed_item from mod_ship.fixes where number = 134")).toEqual([{ ended: false, unarmed_item: null }]);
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
  expect(await rows(h, "select ended, working, capped from mod_ship.fixes where number = 135")).toEqual([{ ended: false, working: false, capped: true }]);
  expect(await waitRow(h, 135)).toMatchObject({ wait_code: "fix_capped" });
  // The kernel's word carries the same reason: it is no close, and no idle grace ends the fix either.
  const unarmed = { position: String(pos++), kind: "task.unarmed", taskId: "t135", body: { module: "ship", agent: "a1", number: 135, item: "i1", why: "parked", reason: cap } };
  expect(((await op(h, "subscriber:ship.on_task", { events: [unarmed] })) as Out[]).filter((e) => e.kind === "close_marked" || e.kind === "create_task")).toEqual([]);
  expect(await rows(h, "select ended, unarmed_item, capped from mod_ship.fixes where number = 135")).toEqual([{ ended: false, unarmed_item: null, capped: true }]);
  await h.db.owner.pool.query("update mod_ship.fixes set at = now() - interval '61 minutes' where number = 135");
  await dueNow(h, 135);
  expect((await tick(h)).filter((e) => e.kind === "close_marked" || e.kind === "create_task")).toEqual([]);
  expect(await waitRow(h, 135)).toMatchObject({ wait_code: "fix_capped" });
  // The kernel resumes it when there is room: its run starts, the task is at work again, and a clean finish ends it as before.
  await taskEvent(h, "attempt.started", "t135");
  expect(await rows(h, "select working, capped from mod_ship.fixes where number = 135")).toEqual([{ working: true, capped: false }]);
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
    const word = { position: String(pos++), kind: "task.unarmed", taskId: `t${n}`, body: { module: "ship", agent: "a1", number: n, item: "i1", why, reason: `the run ${why}` } };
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

// Live 12-10: ~20 adoptions stayed held long after their PRs merged. A PR's close ends its adoption whatever its state and whatever
// the repo's settings now; the rows a migration made active are read from GitHub on the first pass (legacy-import.test.ts).
test("a PR's close ends its adoption whatever its state: a stopped one, and one on a repo Ship is now off for", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 98, 'stopped', 'label', 'h1'), ($1, 99, 'active', 'label', 'h1')", [REPO]);
  await feed(h, event("pull_request.closed", { number: 98, merged: true }));
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { enabled: false } } });
  await feed(h, event("pull_request.closed", { number: 99, merged: false }));
  expect(await rows(h, "select number, state, next_at from mod_ship.adoptions where number in (98, 99) order by number")).toEqual([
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
  await h.facts({ head: "h2", dirty: false, changes: { base: "2".repeat(40), files: [], base_changed: ["src/old.ts"] } });
  const ended = await taskEvent(h, "attempt.done", "t121");
  expect(ended).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("its push landed") }), merge(121, "h2")]));
  expect(tasks(ended)).toEqual([]);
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
  expect(await rows(h, "select ended, moved_to from mod_ship.fixes where number = 123")).toEqual([{ ended: false, moved_to: "h2" }]);
  // Next, someone pushes a commit of their own (h3): the fix's work is on a head that is gone, and it ends.
  await h.facts({ head: "h3", mergesOnly: false, review: { passed: false, open_findings: 2 } });
  await feed(h, event("pull_request.synchronize", { number: 123, head: "h3" }));
  await h.db.owner.pool.query("update mod_ship.adoptions set head_at = now() - interval '3 minutes' where number = 123");
  await dueNow(h, 123);
  const ended = await tick(h);
  expect(ended).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "close_marked", markers: [marker], body: expect.stringContaining("another push moved") })]));
  expect((await h.asked()).filter((a) => "moved" in a).at(-1)).toEqual({ moved: { repo: REPO.toLowerCase(), number: 123, from: "h2", to: "h3" } });
});

// Merge races (12-10): GitHub's merge state is advisory, and a refused or unsent merge is asked again within minutes on a doubling
// backoff (from a minute, at most an hour), never held; a move of the default branch brings the longest-waiting PR forward.
const dueIn = async (x: ShipWorld, n: number) => Number((await rows(x, `select extract(epoch from next_at - now())::float8 as s from mod_ship.adoptions where number = ${n}`))[0]?.s);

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
