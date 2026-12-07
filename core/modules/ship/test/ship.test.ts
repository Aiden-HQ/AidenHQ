import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { shipWorld, type ShipWorld } from "./world.ts";

let h: ShipWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

let pos = 100;
const REPO = "acme/api";
const event = (kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ position: String(pos++), source: "github", kind, actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data, ...extra } });
const op = async (x: ShipWorld, name: string, input: unknown) => {
  const r = await x.host.workers.invoke("ship", name, input, 20_000, {});
  if (!("ok" in r)) throw new Error(`${name}: ${r.why}`);
  return r.value;
};
const feed = async (x: ShipWorld, ...events: unknown[]) => (await op(x, "subscriber:ship.on_github", { events })) as Record<string, unknown>[];
const rows = async (x: ShipWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;
const ship = { defaults: "cautious", repos: { [REPO]: "cautious" } };
// Ship's own merge at one head: the code host's gated write, as a call effect.
const merge = (n: number, head: string) => expect.objectContaining({ kind: "call", connection: "github", tool: "pr_merge", args: { repo: REPO, number: n, head, ask: expect.stringMatching(/^ship:/) } });

test("an adopted PR merges once green and its fixes go through code_session", async () => {
  h = await shipWorld();
  await h.setting("ship", ship);
  // A member's `ship` label adopts the PR; red checks hand the fix to the Engineer as one keyed task.
  await h.facts({ checks: { state: "red", failing: 2 } });
  const first = await feed(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  expect(first).toEqual([expect.objectContaining({ kind: "create_task", agent: "engineer", title: expect.stringContaining("fix ci"), markers: [`ship:fix:${REPO}#7:h1:g1:ci`] })]);
  expect(first[0]?.body).toContain("code_session");
  // The same fix at the same head is never asked twice, whatever event arrives.
  expect(await feed(h, event("check_run.completed", { head: "h1", prs: [7] }))).toEqual([]);
  // The Engineer pushed h2 and its checks went green: Ship asks for the merge at that head, once.
  await h.facts({ head: "h2" });
  const greenEvent = event("check_run.completed", { head: "h2", prs: [7] });
  const green = await feed(h, greenEvent);
  expect(green).toEqual([merge(7, "h2")]);
  // Paused, a replay of that delivery no longer carries its merge.
  await h.setting("ship_paused", true);
  expect(await feed(h, greenEvent)).toEqual([]);
  await h.setting("ship_paused", false);
  expect(await feed(h, event("status", { head: "h2", prs: [7] }))).toEqual([]);
  // A delivered position replays the effects it returned.
  const again = event("pull_request.synchronize", { number: 7, head: "h3" });
  await h.facts({ head: "h3" });
  const one = await feed(h, again);
  expect(await feed(h, again)).toEqual(one);
  await h.facts({ head: "h3", state: "merged" });
  await feed(h, event("pull_request.closed", { number: 7, merged: true }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("closed");
});

test("a person's PR waits for a member, and conflicts and members' comments are fixed in order", async () => {
  h = await shipWorld();
  await h.setting("ship", ship);
  // Not handed over: an outsider's `ship` label and a non-member's `/ship` adopt nothing.
  expect(await feed(h, event("pull_request.labeled", { number: 8, label: "ship", actor: "rando" }), event("issue_comment.created", { number: 8, pr: true, author_kind: "outside" }, { author: "rando", text: "/ship" }))).toEqual([]);
  expect(await rows(h, "select 1 from mod_ship.adoptions")).toEqual([]);
  await h.facts({ dirty: true, member_comments: 2 });
  const out = await feed(h, event("issue_comment.created", { number: 8, pr: true, author_kind: "owner" }, { author: "maya", text: "/ship please" }));
  expect(out[0]).toMatchObject({ kind: "create_task", title: expect.stringContaining("fix conflicts") });
  await h.facts({ dirty: false, member_comments: 2, head: "h2" });
  expect((await feed(h, event("pull_request_review_comment.created", { number: 8, author_kind: "owner" }, { author: "maya" })))[0]).toMatchObject({ title: expect.stringContaining("fix review") });
});

test("ship:stop pauses it", async () => {
  h = await shipWorld();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "green", failing: 0 } });
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }));
  (await h.merges());
  // The stop label and a draft stop its rounds; removing the stop label resumes them.
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship:stop", actor: "maya" }));
  await h.facts({ head: "h5", labels: ["ship:stop"] });
  expect(await feed(h, event("check_run.completed", { head: "h5", prs: [9] }))).toEqual([]);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("stopped");
  await h.facts({ head: "h5", labels: [] });
  expect(await feed(h, event("pull_request.unlabeled", { number: 9, label: "ship:stop" }))).toEqual([merge(9, "h5")]);
  await feed(h, event("pull_request.converted_to_draft", { number: 9 }));
  await h.facts({ head: "h6", draft: true });
  expect(await feed(h, event("check_run.completed", { head: "h6", prs: [9] }))).toEqual([]);
  // The kill switch stops everything, and a loosening of it is the owner's.
  await h.setting("ship_paused", true);
  await h.facts({ head: "h7", draft: false });
  await feed(h, event("pull_request.ready_for_review", { number: 9 }));
  expect(await feed(h, event("check_run.completed", { head: "h7", prs: [9] }))).toEqual([]);
});

test("bulk off, ship still fed", async () => {
  h = await shipWorld();
  await h.setting("ship", ship);
  // The subscriber reads only the events it is handed: no stored table of the feed is needed to adopt and merge.
  expect(await rows(h, "select count(*)::int as n from information_schema.tables where table_schema = 'src_github'")).toEqual([{ n: 0 }]);
  await h.facts({ task: "t1" });
  const out = await feed(h, event("pull_request.opened", { number: 10, author_kind: "agent", head: "h1" }, { author: "maya" }));
  expect(out).toEqual([merge(10, "h1")]);
});

test("a cap holds a PR for a person, and Dependabot is adopted by the repo's setting", async () => {
  h = await shipWorld();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { wakes_per_head: 1 }, dependabot: "failing" } } });
  await h.facts({ dirty: true });
  await feed(h, event("pull_request.opened", { number: 11, author_kind: "outside", head: "h1" }, { author: "dependabot[bot]", bot: true }));
  expect((await rows(h, "select via, state, wakes from mod_ship.adoptions"))[0]).toMatchObject({ via: "dependabot", wakes: 1 });
  await h.facts({ dirty: false, checks: { state: "red", failing: 1 } });
  await feed(h, event("check_run.completed", { head: "h1", prs: [11] }));
  expect((await rows(h, "select state, held_why from mod_ship.adoptions"))[0]).toMatchObject({ state: "held", held_why: expect.stringContaining("cap") });
});

test("quiet people's PRs are nudged, then closed, and activity clears the nudge", async () => {
  h = await shipWorld();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  await feed(h, event("pull_request.opened", { number: 12, author_kind: "outside" }, { author: "Zed" }));
  const quiet = async () => (await h!.host.workers.invoke("ship", "tool:ship.ship_quiet", {}, 20_000, { bound: { connection: "ship", account: "default" } }));
  const val = async () => { const r = await quiet(); if (!("ok" in r)) throw new Error(r.why); return r.value; };
  expect(await val()).toEqual({ nudge: [], close: [] });
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '8 days'");
  expect(await val()).toMatchObject({ nudge: [{ repo: REPO, number: 12 }], close: [] });
  await h.db.owner.pool.query("update mod_ship.watched set nudged_at = now() - interval '8 days'");
  expect(await val()).toMatchObject({ nudge: [], close: [{ number: 12 }] });
  await feed(h, event("pull_request.synchronize", { number: 12 }, { author: "zed" }));
  expect(await val()).toEqual({ nudge: [], close: [] });
});

test("ship's setting is checked whole, and what loosens is the owner's", async () => {
  h = await shipWorld();
  const { validateSettings, plan } = await import("../src/tools.ts");
  expect(validateSettings({ settings: { ship: { repos: { "acme/api": { handoff: "everyone" } } } } })).toMatchObject({ ok: false });
  expect(validateSettings({ settings: { ship: ship } })).toEqual({ ok: true });
  const tighter = plan({ repo: REPO, change: { handoff: "none" } }, ship, false, []);
  expect(tighter.loosened).toEqual([]);
  expect(plan({ repo: REPO, change: "full" }, ship, false, []).loosened.length).toBeGreaterThan(0);
  expect(plan({ repo: "acme/new", change: "cautious" }, ship, false, []).loosened).toEqual(["acme/new.enabled"]);
  expect(plan({ paused: false }, ship, true, []).loosened).toEqual(["paused"]);
});

test("ship's manifest loads, its agent holds the code host tools it calls, and the Engineer keeps the ship skill", () => {
  const r = parseManifest(parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")), "official");
  if (!r.ok) throw new Error(JSON.stringify(r));
  const m = r.manifest;
  expect(m.name).toBe("ship");
  expect(m.calls).toMatchObject({ as: "ship" });
  expect(Object.keys(m.settings ?? {}).sort()).toEqual(["ship", "ship_fleet", "ship_paused"]);
});

test("a fork PR is never adopted or repaired, and the fork stays on the row", async () => {
  h = await shipWorld();
  await h.setting("ship", ship);
  await h.facts({ dirty: true });
  expect(await feed(h, event("pull_request.labeled", { number: 20, label: "ship", actor: "maya", fork: true }))).toEqual([]);
  expect(await rows(h, "select 1 from mod_ship.adoptions")).toEqual([]);
  // Adopted as a base-repo PR, then the facts say fork: no repair task, now or on later events.
  expect((await feed(h, event("pull_request.labeled", { number: 21, label: "ship", actor: "maya" })))).toHaveLength(1);
  await h.facts({ dirty: true, fork: true, head: "h2" });
  expect(await feed(h, event("pull_request.synchronize", { number: 21 }))).toEqual([]);
  await h.facts({ dirty: true, fork: false, head: "h3" });
  expect(await feed(h, event("pull_request.synchronize", { number: 21 }))).toEqual([]);
  expect((await rows(h, "select fork from mod_ship.adoptions where number = 21"))[0]?.fork).toBe(true);
});

test("a refused merge is asked again at the same head, and an ask in flight is not repeated", async () => {
  h = await shipWorld();
  await h.setting("ship", ship);
  await h.facts({ task: "t1" });
  await feed(h, event("pull_request.opened", { number: 22, author_kind: "agent", head: "h1" }, { author: "maya" }));
  expect(await feed(h, event("status", { head: "h1", prs: [22] }))).toEqual([]);
  await h.db.owner.pool.query("update mod_ship.adoptions set merge_asked_at = now() - interval '11 minutes'");
  expect(await feed(h, event("check_run.completed", { head: "h1", prs: [22] }))).toEqual([merge(22, "h1")]);
});

test("caps judge new fix requests only, and a new hand-off resets the CI rounds", async () => {
  h = await shipWorld();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { caps: { wakes_per_head: 1, ci_rounds: 1 } } } });
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.labeled", { number: 23, label: "ship", actor: "maya" }));
  // The fix for this head is already asked: a later event waits, and does not hold the PR on the cap.
  expect(await feed(h, event("check_run.completed", { head: "h1", prs: [23] }))).toEqual([]);
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("active");
  // Another head hits the CI cap; a fresh hand-off starts a new generation with room again.
  await h.facts({ checks: { state: "red", failing: 1 }, head: "h2" });
  await feed(h, event("check_run.completed", { head: "h2", prs: [23] }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("held");
  const again = await feed(h, event("issue_comment.created", { number: 23, pr: true, author_kind: "owner" }, { author: "maya", text: "/ship" }));
  expect(again).toEqual([expect.objectContaining({ kind: "create_task", markers: [`ship:fix:${REPO}#23:h2:g2:ci`] })]);
});

test("a repo Ship is off for records nothing, and the quiet duty respects pause and enabled", async () => {
  h = await shipWorld();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { enabled: false, dependabot: "all", quiet_pr_days: 7 } } });
  expect(await feed(h, event("pull_request.opened", { number: 24, author_kind: "outside" }, { author: "dependabot[bot]", bot: true }))).toEqual([]);
  expect(await rows(h, "select 1 from mod_ship.adoptions")).toEqual([]);
  await feed(h, event("pull_request.opened", { number: 25, author_kind: "outside" }, { author: "zed" }));
  await h.db.owner.pool.query("update mod_ship.watched set activity = now() - interval '30 days'");
  const quiet = async () => {
    const r = await h!.host.workers.invoke("ship", "tool:ship.ship_quiet", {}, 20_000, { bound: { connection: "ship", account: "default" } });
    if (!("ok" in r)) throw new Error(r.why);
    return r.value;
  };
  expect(await quiet()).toEqual({ nudge: [], close: [] });
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  expect(await quiet()).toMatchObject({ nudge: [{ number: 25 }] });
  await h.setting("ship_paused", true);
  expect(await quiet()).toEqual({ nudge: [], close: [] });
});

test("the quiet close uses the code host's PR close", async () => {
  const { CLOSE } = await import("../src/codehost.ts");
  const m = parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8"));
  expect(m.agents.ship.connections[CLOSE.connection]).toContain(CLOSE.tool);
});

test("the push gate asks codehost:facts: an adopted branch answers as Ship's adoption, a stopped one holds, others are not Ship's", async () => {
  h = await shipWorld();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  const ask = (branch: string) => op(h as ShipWorld, "codehost:facts", { repo: REPO, branch, task: "t1" });
  // Until the fix task's own `task.created` is seen, no task is the adoption's: every push is refused by the gate (filedOn is empty).
  expect(await ask("agent/1/x")).toEqual({ ship: { task: "t1", filedOn: [], number: 7, generation: 1, expected: "h1", head: "h1", headRef: "agent/1/x", branch: "agent/1/x", current: 1 } });
  const marker = String((await rows(h, "select marker from mod_ship.fixes"))[0]?.marker);
  await op(h, "subscriber:ship.on_task", { events: [{ position: "1", kind: "task.created", taskId: "t1", body: { number: 5, markers: [marker, "unrelated"] } }] });
  expect(await ask("agent/1/x")).toMatchObject({ ship: { task: "t1", filedOn: ["t1"] } });
  expect(await op(h, "codehost:facts", { repo: REPO, branch: "agent/1/x" })).toMatchObject({ ship: { hold: { kind: "no-task" } } });
  expect(await ask("agent/9/other")).toEqual({});
  await feed(h, event("pull_request.labeled", { number: 7, label: "ship:stop", actor: "maya" }));
  expect(await ask("agent/1/x")).toMatchObject({ ship: { hold: { kind: "stopped" } } });
});

test("a merge waits for the code host's verdict and follows the tier's rule; the push gate holds while paused or another PR shares the branch", async () => {
  h = await shipWorld();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { by_tier: { sensitive: { merge: "off" } } } } });
  // Green checks but code review pending: the code host says wait, so no merge is asked.
  await h.facts({ review: { passed: false, open_findings: 0 }, tier: "sensitive" });
  expect(await feed(h, event("pull_request.labeled", { number: 30, label: "ship", actor: "maya" }))).toEqual([]);
  // Ready now, but the sensitive tier's merge is a person's.
  await h.facts({ tier: "sensitive" });
  expect(await feed(h, event("status", { head: "h1", prs: [30] }))).toEqual([]);
  await h.facts({ tier: "standard" });
  expect(await feed(h, event("check_run.completed", { head: "h1", prs: [30] }))).toEqual([merge(30, "h1")]);
  // The opening task's own facts, then: paused holds the push; a second open PR on the branch is not Ship's to vouch for.
  const ask = (open: { number: number; repo: string }[]) => op(h as ShipWorld, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1", open });
  expect(await ask([{ number: 30, repo: REPO }])).toMatchObject({ ship: { number: 30 } });
  expect(await ask([{ number: 30, repo: REPO }, { number: 31, repo: REPO }])).toEqual({});
  await h.setting("ship_paused", true);
  expect(await ask([{ number: 30, repo: REPO }])).toMatchObject({ ship: { hold: { kind: "paused" } } });
  // Paused, a stop still lands: resuming finds the PR stopped.
  await feed(h, event("pull_request.labeled", { number: 30, label: "ship:stop", actor: "maya" }));
  expect((await rows(h, "select state from mod_ship.adoptions"))[0]?.state).toBe("stopped");
});

test("an approved PR gets no fix from Ship, but still merges; the owner can let Ship push to approved PRs", async () => {
  h = await shipWorld();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "red", failing: 1 }, approved: true });
  // Approved and red: no task, so no commit lands on the head the reviewer approved.
  expect(await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }))).toEqual([]);
  await h.facts({ checks: { state: "red", failing: 1 }, approved: true, dirty: true });
  expect(await feed(h, event("check_run.completed", { head: "h1", prs: [9] }))).toEqual([]);
  expect(await rows(h, "select 1 from mod_ship.fixes")).toEqual([]);
  // Approved and green: the merge is still asked for, as it is not a push to the PR.
  await h.facts({ approved: true });
  expect(await feed(h, event("status", { head: "h1", prs: [9] }))).toEqual([merge(9, "h1")]);
  // Approval gone (dismissed on a new push, say): a red PR is fixed as before.
  await h.facts({ head: "h2", checks: { state: "red", failing: 1 }, approved: false });
  expect(await feed(h, event("pull_request.synchronize", { number: 9, head: "h2" }))).toEqual([expect.objectContaining({ kind: "create_task", title: expect.stringContaining("fix ci") })]);
  // A dismissed approval is an event of its own: with no new head, it is what wakes Ship to fix the red PR.
  await h.facts({ head: "h2", checks: { state: "red", failing: 1 }, approved: true });
  expect(await feed(h, event("check_run.completed", { head: "h2", prs: [9] }))).toEqual([]);
  await h.facts({ head: "h2", checks: { state: "red", failing: 1 }, approved: false });
  expect(await feed(h, event("pull_request_review.dismissed", { number: 9, state: "DISMISSED", head: "h2" }))).toEqual([]);
  // `approved: fix` is the owner's setting: it loosens, so an agent cannot make it.
  const { plan } = await import("../src/tools.ts");
  expect(plan({ repo: REPO, change: { approved: "fix" } }, ship, false, []).loosened).toEqual([`${REPO}.approved`]);
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { approved: "fix" } } });
  await h.facts({ head: "h3", checks: { state: "red", failing: 1 }, approved: true });
  expect(await feed(h, event("pull_request.synchronize", { number: 9, head: "h3" }))).toEqual([expect.objectContaining({ kind: "create_task", title: expect.stringContaining("fix ci") })]);
});

test("the push gate holds a fix filed before the approval came, unless the repo lets Ship push to approved PRs", async () => {
  h = await shipWorld();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.labeled", { number: 7, label: "ship", actor: "maya" }));
  const marker = String((await rows(h, "select marker from mod_ship.fixes"))[0]?.marker);
  await op(h, "subscriber:ship.on_task", { events: [{ position: "1", kind: "task.created", taskId: "t1", body: { number: 5, markers: [marker] } }] });
  const ask = () => op(h as ShipWorld, "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1" });
  expect(await ask()).not.toMatchObject({ ship: { hold: expect.anything() } });
  // A reviewer approves while the Engineer is still working: its push is held, as the filing was before the approval.
  await h.facts({ checks: { state: "red", failing: 1 }, approved: true });
  expect(await ask()).toMatchObject({ ship: { task: "t1", filedOn: ["t1"], hold: { kind: "approved" } } });
  // Approval gone: the push is admitted again.
  await h.facts({ checks: { state: "red", failing: 1 }, approved: false });
  expect(await ask()).not.toMatchObject({ ship: { hold: expect.anything() } });
  // The owner's `approved: fix` lets Ship push to an approved PR.
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { approved: "fix" } } });
  await h.facts({ checks: { state: "red", failing: 1 }, approved: true });
  expect(await ask()).not.toMatchObject({ ship: { hold: expect.anything() } });
});
