import { commandTimes } from "../../image/runner/harness-codex.ts";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { append } from "../../src/events/index.ts";
import { TaskId, type AgentId } from "../../src/kinds/index.ts";
import { coreTools } from "../../src/loop/index.ts";
import { linkedSaid, readLinked, unstampRecheck, agentReview, blockedCycles, coachDue, createTask, dueList, fleetDue, fleetStatus, linkedAsks, normalizeError, ownerCards, ownerRecheck, pingPong, recheckRows, recordReview, repeatedFailures, reviewHistory, spendSpike, syncModuleSubscriptions, RecheckSlice } from "../../src/work/index.ts";
import type { LinkedFact } from "@aidenhq/core-sdk/official";
import { world, type World } from "../fixture.ts";

// The legacy Fleet Steward's reads ported onto the core (the tool audit's Steward rows): the cards that reached the owner, the
// review due list and record, the owner-task recheck, the detector's rules, and the handbook read a page at a time.

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const NOW = Date.parse("2026-11-23T12:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const due = (o: Partial<Parameters<typeof dueList>[0]>) => dueList({ agents: [], reviews: [], corrections: [], flags: [], now: NOW, ...o });

test("coach_due's list: a new agent every run, daily until day 9, then weekly; an inconclusive review cools down; at most 3 with the oldest weekly first", () => {
  const a = (id: string, h: number | null) => ({ id, key: id, name: id, createdAt: h === null ? null : ago(h) });
  expect(due({ agents: [a("fresh", 10)] }).due[0]?.reasons).toEqual(["new: every run for its first 2 days"]);
  // Day 5: daily, so a review 10 hours ago is enough; one 23 hours ago is not.
  expect(due({ agents: [a("young", 5 * 24)], reviews: [{ agentId: "young", at: ago(10), outcome: "reviewed" }] }).due).toEqual([]);
  expect(due({ agents: [a("young", 5 * 24)], reviews: [{ agentId: "young", at: ago(23), outcome: "reviewed" }] }).due[0]?.reasons).toEqual(["new: daily until day 9"]);
  // An old agent (or one with no known start) is weekly; an inconclusive review holds it for 12 hours and never counts.
  expect(due({ agents: [a("old", null)] }).due[0]?.reasons).toEqual(["weekly: never reviewed"]);
  expect(due({ agents: [a("old", null)], reviews: [{ agentId: "old", at: ago(2), outcome: "inconclusive" }] }).due).toEqual([]);
  expect(due({ agents: [a("old", null)], reviews: [{ agentId: "old", at: ago(13), outcome: "inconclusive" }] }).due[0]?.reasons).toEqual(["weekly: never reviewed"]);
  // A correction or a health flag since the last review triggers one reviewed yesterday.
  const recent = (id: string) => ({ agentId: id, at: ago(24), outcome: "reviewed" as const });
  expect(due({ agents: [a("c", null)], reviews: [recent("c")], corrections: [{ agentId: "c", at: ago(1) }] }).due[0]?.reasons).toEqual(["owner correction since the last review (1)"]);
  expect(due({ agents: [a("f", null)], reviews: [recent("f")], flags: [{ agentId: "f", at: ago(1), key: "failing" }] }).due[0]?.reasons).toEqual(["health flag changed since the last review: failing"]);
  // Five due: the oldest weekly takes the reserved slot, then the triggered ones; two wait.
  const all = due({
    agents: [a("w1", null), a("w2", null), a("t1", null), a("t2", null), a("n", 1)],
    reviews: [{ agentId: "w1", at: ago(24 * 9), outcome: "reviewed" }, { agentId: "w2", at: ago(24 * 8), outcome: "reviewed" }, recent("t1"), recent("t2")],
    corrections: [{ agentId: "t1", at: ago(1) }, { agentId: "t2", at: ago(1) }],
  });
  expect(all.due.map((d) => d.agent_key)).toEqual(["w1", "n", "t1"]);
  expect(all.waiting).toBe(2);
});

/** A run of `agent` on `task` with its own times (minutes ago), outside the scheduler. */
let item = 0;
const run = async (x: World, agent: AgentId, task: TaskId, o: { state: "done" | "failed" | "running"; started: number; ended?: number; why?: string }) => {
  const wi = `test:${++item}`;
  await x.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [x.ws, wi, agent, task]);
  await x.q(
    `insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, fence, started_at, ended_at, why)
     values ($1, $2, $3, $4, $2, $5, 'owner', $6, 1, now() - make_interval(mins => $7::int), case when $8::int is null then null else now() - make_interval(mins => $8::int) end, $9)`,
    [x.ws, crypto.randomUUID(), agent, task, wi, o.state, o.started, o.state === "running" ? null : (o.ended ?? o.started), o.why ?? null],
  );
};
/** A task for `agent` whose own scheduled run is moved three days back, so only the runs a test adds are recent. */
const quiet = async (x: World, agent: AgentId, title: string, parent?: TaskId) => {
  const t = await x.task(agent, { title, ...(parent ? { parent } : {}) });
  await x.settled(t);
  await x.q("update core.attempts set started_at = now() - interval '3 days', ended_at = now() - interval '3 days' where task_id = $1", [t]);
  return t;
};
const num = async (x: World, t: TaskId) => Number((await x.q("select number from core.tasks where id = $1", [t]))[0].number);

test("coach_record records once per agent per run, coach_due reads it with the owner's corrections and the run's health flags", async () => {
  w = await world();
  const steward = await w.agent("steward", true);
  const b = await w.agent("b");
  const c = await w.agent("c");
  const t = await quiet(w, steward, "Agent Coach: review");
  const bt = await quiet(w, b, "b's work");
  const ct = await quiet(w, c, "c's work");
  // Each agent's first run a month ago: all three are past their first 9 days, so weekly.
  await w.q("update core.attempts set started_at = '2026-01-01T00:00:00Z' where task_id = any($1)", [[t, bt, ct]]);
  const now = new Date();
  const first = await w.tx((x) => coachDue(x.tx, x.ws, steward, now));
  expect(first.due.map((d) => d.agent_key)).toEqual(["b", "c", "steward"]);
  const attempt = String((await w.q("select id from core.attempts where task_id = $1 limit 1", [t]))[0].id);
  const rec = (key: string) => w!.tx((x) => recordReview(x.tx, x.ws, { agent: steward, attempt }, { agent_key: key, outcome: "reviewed", findings: 1, filed: ["#12"], note: "one rule <!--x--> broken" }));
  expect(await rec("b")).toEqual({ recorded: true, agent_key: "b", outcome: "reviewed" });
  expect(await rec("b")).toEqual({ refused: "this run already recorded its review of b: once per agent per run" });
  expect(await rec("nobody")).toEqual({ refused: 'no agent with key "nobody"' });
  const after = await w.tx((x) => coachDue(x.tx, x.ws, steward, now));
  expect(after.due.map((d) => d.agent_key)).toEqual(["c", "steward"]);
  expect((await w.tx((x) => reviewHistory(x.tx, x.ws, steward, new Date()))).reviews).toEqual([expect.objectContaining({ agent_key: "b", outcome: "reviewed", findings: 1, filed: ["#12"], note: "one rule x broken" })]);
  // Two hours on, the owner corrects b and its last 3 runs fail: b is due again, for both.
  await w.q("update core.agent_reviews set at = now() - interval '2 hours'");
  const comment = (await w.q("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, $3, 'owner', 'Not right') returning id", [w.ws, bt, JSON.stringify(w.owner)]))[0].id;
  await w.q("insert into core.corrections (workspace_id, task_id, comment_id, body, by_user) values ($1, $2, $3, 'not like that', $4)", [w.ws, bt, comment, w.ownerId]);
  for (const m of [30, 20, 10]) await run(w, b, bt, { state: "failed", started: m + 1, ended: m, why: "the vendor refused the key" });
  const again = await w.tx((x) => coachDue(x.tx, x.ws, steward, now));
  expect(again.due.find((d) => d.agent_key === "b")?.reasons).toEqual(["owner correction since the last review (1)", `health flag changed since the last review: failing, repeat:#${await num(w, bt)}`]);
}, 60_000);

test("fleet_owner_cards lists the decisions put to the owner, newest first, paged by `after`; the owner's own writes are not cards", async () => {
  w = await world();
  const b = await w.agent("b");
  const t = await quiet(w, b, "send it");
  const attempt = String((await w.q("select id from core.attempts where task_id = $1 limit 1", [t]))[0].id);
  const write = async (tool: string, minsAgo: number, decision?: "pending" | "approved") => {
    const id = crypto.randomUUID();
    await w!.q(
      `insert into core.writes (workspace_id, id, attempt_id, task_id, agent_id, connection, tool, args, digest, effect_key, authority, state, created_at)
       values ($1, $2, $3, $4, $5, 'chat', $6, '{}', $7, $10, 'owner', $8, now() - make_interval(mins => $9::int))`,
      [w!.ws, id, attempt, t, b, tool, createHash("sha256").update(id).digest("hex"), decision === "pending" ? "awaiting_decision" : "intent", minsAgo, `key:${id}`],
    );
    if (decision)
      await w!.q(
        "insert into core.decisions (workspace_id, task_id, write_id, origin_key, digest, state, decided_by, via, reason, expires_at) values ($1, $2, $3, $7, 'd', $4, $5, $6, 'the reviewer wants the owner', now() + interval '1 day')",
        [w!.ws, t, id, decision, decision === "approved" ? JSON.stringify({ user: w!.ownerId }) : null, decision === "approved" ? "board" : null, `origin:${id}`],
      );
  };
  await write("send", 30, "approved");
  await write("post", 20, "pending");
  await write("quiet", 10);
  const page = await w.tx((x) => ownerCards(x.tx, x.ws, undefined, 1));
  expect(page.cards).toEqual([expect.objectContaining({ tool: "chat.post", state: "pending", task: await num(w, t), filed_by: "b", sentence: "b wants to post on chat", reason: "the reviewer wants the owner", decided_by: null })]);
  const next = await w.tx((x) => ownerCards(x.tx, x.ws, page.next ?? undefined, 20));
  expect(next.cards).toEqual([expect.objectContaining({ tool: "chat.send", state: "approved", decided_by: "the owner (board)" })]);
  expect(next.next).toBeNull();
}, 60_000);

test("owner_tasks_recheck takes 20 owner tasks untouched 48 hours, least recently checked first, marks them, and names each linked address and what finishes the ask", async () => {
  w = await world();
  const b = await w.agent("b");
  const owner = async (title: string, body: string, labels: string[] = []) => {
    const t = await w!.tx((x) => createTask(x, { title, body, assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
    await w!.q("update core.tasks set updated_at = now() - interval '3 days', labels = $2 where id = $1", [t, labels]);
    return t;
  };
  const merge = await owner("Merge the retry fix", `PR: https://github.com/acme/app/pull/12\nAlso see https://github.com/acme/app/pull/13 and https://files.test/signed?sig=${"s".repeat(600)}`);
  // Filed by an agent: its `PR:` line is the ask.
  await w.q("update core.tasks set created_by = $2 where id = $1", [merge, JSON.stringify({ kind: "agent", agent: b, attempt: "a1" })]);
  const review = await owner("Look at the deck", "No links here.");
  // The ask is read from the whole first line, though the title (and the row) keeps its first 120 characters.
  const long = await owner(`Review ${"x".repeat(130)} and merge`, "PR: https://github.com/acme/app/pull/14");
  await owner("Daily brief", "A report.", ["report"]);
  const fresh = await w.tx((x) => createTask(x, { title: "fresh", body: "", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  // Snoozed by the owner: left out until its date, as on Home.
  const snoozed = await owner("Later, please", "");
  await w.q("insert into core.snoozes (workspace_id, user_id, ref, until) values ($1, $2, $3, now() + interval '2 days')", [w.ws, w.ownerId, `task:${snoozed}`]);
  const first = await w.tx((x) => ownerRecheck(x.tx, x.ws, new Date()));
  expect(first.due).toBe(3);
  expect(first.tasks.map((r) => r.task)).toEqual([await num(w, merge), await num(w, review), await num(w, long)]);
  expect(first.tasks[2]).toMatchObject({ finishes: "merge", title: expect.stringMatching(/^Review x+\.\.\.$/) });
  expect(first.tasks[0]).toMatchObject({ status: "open", idle_days: 3, filed_by: "agent", asked_at: expect.any(String), finishes: "merge", asks: "https://github.com/acme/app/pull/12", links: ["https://github.com/acme/app/pull/12", "https://github.com/acme/app/pull/13"] });
  expect(first.tasks[1]?.links).toEqual([]);
  expect(first.tasks.map((r) => r.task)).not.toContain(await num(w, fresh));
  // Both were checked; the one checked longer ago comes first next time.
  await w.q("update core.owner_rechecks set checked_at = now() - interval '1 hour' where task_id = $1", [review]);
  await w.q("update core.owner_rechecks set checked_at = now() - interval '30 minutes' where task_id = $1", [long]);
  expect((await w.tx((x) => ownerRecheck(x.tx, x.ws, new Date()))).tasks.map((r) => r.task)).toEqual([await num(w, review), await num(w, long), await num(w, merge)]);
}, 60_000);

test("fleet_status lists the detector's rules from the core's rows: shared failures, repeats, ping-pong, long runs, duplicates, cycles and unanswered chats", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  // The same failure on 3 tasks in 30 minutes is one component down; one task failing alone is not.
  const tasks = [await quiet(w, a, "one"), await quiet(w, a, "two"), await quiet(w, a, "three")];
  for (const [i, t] of tasks.entries()) await run(w, a, t, { state: "failed", started: 6 + i, ended: 5 + i, why: `engine crashed on task WOR-${10 + i} (job 4f3a2b1c)` });
  // A loop: one task's runs fail the same way 3 times in 30 minutes, the newest within the hour.
  const loop = await quiet(w, b, "loop");
  for (const m of [40, 30, 20]) await run(w, b, loop, { state: "failed", started: m + 1, ended: m, why: "rate limited" });
  // Ping-pong: 5 runs alternating between a and b in 12 hours.
  const pp = await quiet(w, a, "ping pong");
  for (const [i, ag] of [a, b, a, b, a].entries()) await run(w, ag, pp, { state: "done", started: 300 - i * 50, ended: 299 - i * 50 });
  // A run going 4 hours.
  const long = await quiet(w, b, "long");
  await run(w, b, long, { state: "running", started: 240 });
  // Two open tasks for one agent with the same title; a short title never counts.
  const d1 = await quiet(w, a, "Export the weekly report");
  const d2 = await quiet(w, a, "export the weekly report!");
  // Two tasks blocked on each other.
  const [x1, x2] = [await quiet(w, b, "first half"), await quiet(w, b, "second half")];
  await w.q("insert into core.task_blockers (workspace_id, task_id, blocker_id, authority) values ($1, $2, $3, 'owner'), ($1, $3, $2, 'owner')", [w.ws, x1, x2]);
  // A chat with the owner's message 20 minutes old and no reply; another answered.
  const chat = async (key: AgentId, answered: boolean) => {
    const t = await quiet(w!, key, "chat");
    await w!.q("update core.tasks set chat_agent = $2 where id = $1", [t, key]);
    await w!.q("insert into core.comments (workspace_id, task_id, author, authority, body, at) values ($1, $2, $3, 'owner', 'hello?', now() - interval '20 minutes')", [w!.ws, t, JSON.stringify(w!.owner)]);
    if (answered) await w!.q("insert into core.comments (workspace_id, task_id, author, authority, body, at) values ($1, $2, $3, 'external', 'on it', now() - interval '18 minutes')", [w!.ws, t, JSON.stringify({ kind: "agent", agent: key, attempt: "x" })]);
    return t;
  };
  const silent = await chat(a, false);
  await chat(b, true);

  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.shared_failures.items).toEqual([expect.objectContaining({ why: "engine crashed on task # (job #)", count: 3 })]);
  expect(s.repeat_failures.items).toEqual([expect.objectContaining({ task: await num(w, loop), agent: "b", ending: "rate limited", runs: 3 })]);
  expect(s.ping_pong.items).toEqual([expect.objectContaining({ task: await num(w, pp), agents: ["a", "b"], runs: 5 })]);
  expect(s.long_runs.items).toEqual([expect.objectContaining({ task: await num(w, long), agent: "b" })]);
  expect(s.duplicate_tasks.items).toEqual([{ agent: "a", title: expect.any(String), tasks: [await num(w, d1), await num(w, d2)] }]);
  expect(s.blocked_cycles.items).toEqual([{ tasks: [await num(w, x1), await num(w, x2)] }]);
  // A run parked on the owner's answer waits by design: not a long run.
  await w.q("update core.attempts set waiting = '{\"kind\":\"reply\"}' where task_id = $1 and state = 'running'", [long]);
  expect((await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).long_runs.items).toEqual([]);
  expect(s.unanswered_chats.items).toEqual([expect.objectContaining({ task: await num(w, silent), agent: "a" })]);
}, 90_000);

test("fleet_status's dead_events (poison until replayed, refused effects and items) and routine_lag", async () => {
  w = await world();
  const d = (subjectKind: string, subject: string, outcome: string, ago: string, resolved = false) =>
    w!.q(`insert into core.dispositions (workspace_id, subject_kind, subject, position, outcome, why, at, resolved_at) values ($1, $2, $3, 42, $4, 'boom', now() - $5::interval, ${resolved ? "now()" : "null"})`, [w!.ws, subjectKind, subject, outcome, ago]);
  await d("subscription", "subscription:s1", "poison", "30 days");
  await d("subscription", "subscription:s2", "poison", "1 hour", true);
  await d("source", "github:acct:feed:o/r", "invalid_item", "2 days");
  await d("source", "github:acct:feed:o/x", "invalid_item", "8 days");
  await d("subscription", "subscription:s3", "refused", "1 hour");
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.dead_events.items.map((r) => [r.subject, r.outcome, r.count])).toEqual([["subscription:s1", "poison", 1], ["github:acct:feed:o/r", "invalid_item", 1], ["subscription:s3", "refused", 1]]);
  // One row per subject and outcome: a second poisoned event of s1 counts.
  await d("subscription", "subscription:s1", "poison", "29 days");
  expect((await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).dead_events.items[0]).toMatchObject({ subject: "subscription:s1", outcome: "poison", count: 2, why: "boom" });
  // A routine subscription stopped behind a retention gap is listed from the gap; one reading is not (the consumer keeps a
  // live one at the head, so its lag rule is the same read: the oldest unread event's age).
  const a = await w.agent("a");
  await w.q("insert into core.subscriptions (workspace_id, agent_id, owner_kind, routine, state) values ($1, $2, 'agent', 'a.stopped', 'behind'), ($1, $2, 'agent', 'a.reading', 'active')", [w.ws, a]);
  const stopped = String((await w.q("select id from core.subscriptions where routine = 'a.stopped'"))[0].id);
  await d("subscription", `subscription:${stopped}`, "window_expired", "20 minutes");
  const later = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(later.routine_lag.items.map((r) => [r.routine, r.state])).toEqual([["a.stopped", "behind"]]);
}, 60_000);
test("fleet_status feed_lag: a module subscription whose events have waited over 10 minutes and one retention overtook are listed; a current one is quiet", async () => {
  w = await world();
  // Three subscriptions on one connection, each a different resource, so one event cannot age two.
  await w.tx((x) =>
    syncModuleSubscriptions(x.tx, x.ws, "watcher", [
      { handler: "on_old", filter: { connection: "github", resource: ["old"], kind: ["pull_request.opened"] } },
      { handler: "on_new", filter: { connection: "github", resource: ["new"], kind: ["pull_request.opened"] } },
      { handler: "on_behind", filter: { connection: "github", resource: ["behind"], kind: ["pull_request.opened"] } },
    ]),
  );
  const now = new Date("2026-12-10T04:30:00Z");
  const event = (id: string, resource: string, minsAgo: number) =>
    w!.tx((x) => append(x.tx, x.ws, { source: "github", sourceId: id, kind: "pull_request.opened", actor: { kind: "connector", connection: "github", externalId: "u", attestedOwner: false }, body: { resource, id }, at: new Date(now.getTime() - minsAgo * 60_000) }));
  await event("old-1", "old", 11);
  await event("new-1", "new", 1);
  // Retention took events this subscription never read: it stopped, and the row stays until a resync.
  const behind = String((await w.q("select id from core.subscriptions where module = 'watcher' and handler = 'on_behind'"))[0]?.id);
  await w.q("update core.subscriptions set state = 'behind' where id = $1", [behind]);
  await w.q("insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, at) values ($1, 'subscription', $2, 'window_expired', 'retention removed events this subscription had not read', $3)", [w.ws, `subscription:${behind}`, new Date(now.getTime() - 30 * 60_000)]);
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([
    { subscription: expect.any(String), reader: "module:watcher:on_behind", connection: "github", position: expect.any(String), waiting: 0, state: "behind", since: new Date(now.getTime() - 30 * 60_000) },
    { subscription: expect.any(String), reader: "module:watcher:on_old", connection: "github", position: expect.any(String), waiting: 1, state: "active", since: new Date(now.getTime() - 11 * 60_000) },
  ]);
}, 30_000);

test("fleet_status feed_lag applies delivery's read gate and released-copy route", async () => {
  w = await world();
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "intake", [{ handler: "batch", filter: { connection: "slack", resource: "*", kind: ["message"] } }]));
  const now = new Date("2026-12-10T04:30:00Z");
  const ago = (mins: number) => new Date(now.getTime() - mins * 60_000);
  const actor = { kind: "connector" as const, connection: "slack", externalId: "u", attestedOwner: false };
  await w.tx((x) => append(x.tx, x.ws, { source: "slack", sourceId: "m-1", kind: "message", actor, body: { resource: "chan", text: "hi" }, at: ago(11) }));
  const copy = await w.tx((x) => append(x.tx, x.ws, { source: "release:slack", sourceId: "copy-1", kind: "message", actor, body: { resource: "chan", text: "held" }, at: ago(21) }));
  if ("duplicate" in copy) throw new Error("the released copy was not logged");
  // Slack is a source connection whose owner is another module: Intake reads it only as its `calls.as` agent, with a read grant.
  const gate = {
    readsOf: (c: string) => (c === "slack" ? ["slack_read_channel"] : undefined),
    ownerOf: (c: string) => (c === "slack" ? "slack" : undefined),
    callsOf: (m: string) => (m === "intake" ? { as: "inbox-agent", tools: {} } : undefined),
  };
  const inbox = await w.agent("inbox-agent", false, "intake");
  let s = await w.tx((x) => fleetStatus(x.tx, x.ws, now, 0, { gate }));
  expect(s.feed_lag.items).toEqual([]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'slack', 'slack_read_channel')", [w.ws, inbox]);
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now, 0, { gate }));
  expect(s.feed_lag.items).toEqual([expect.objectContaining({ reader: "module:intake:batch", connection: "slack", waiting: 1, state: "active", since: ago(11) })]);
  // A hand-back reaches module code only once the router marks it released; until then delivery would drop it.
  await w.q("insert into core.event_routes (workspace_id, position, route) values ($1, $2, 'released')", [w.ws, copy.position.toString()]);
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now, 0, { gate }));
  expect(s.feed_lag.items).toEqual([expect.objectContaining({ waiting: 2, since: ago(21) })]);
}, 30_000);

test("fleet_status feed_lag counts a code.pushed only for the module whose own subscriber filed its task", async () => {
  w = await world();
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "ship", [{ handler: "on_push", filter: { connection: "core", resource: "*", kind: ["code.pushed"] } }]));
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "other", [{ handler: "on_push", filter: { connection: "core", resource: "*", kind: ["code.pushed"] } }]));
  const worker = await w.agent("worker");
  const now = new Date("2026-12-10T04:30:00Z");
  const at = new Date(now.getTime() - 11 * 60_000);
  // A task Ship's own subscriber filed: the create_task effect, the subscriber input that names the module, and its filer.
  const fix = await w.tx((x) =>
    createTask(x, {
      title: "Ship's fix",
      assignee: { agent: worker },
      by: { kind: "system" },
      authority: "owner",
      effect: { key: "test:ship-fix", item: "item" },
      input: { key: "test:ship-fix", body: { kind: "subscriber", module: "ship", position: "0" } },
      filedBy: "ship",
    }),
  );
  const push = (sourceId: string, taskId?: TaskId) =>
    w!.tx((x) => append(x.tx, x.ws, { source: "core", sourceId, kind: "code.pushed", actor: { kind: "system" }, ...(taskId ? { taskId } : {}), body: { repo: "acme/private", branch: "b", head: "h" }, at }));
  await push("ship-push", fix);
  await push("taskless-push");
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([expect.objectContaining({ reader: "module:ship:on_push", connection: "core", waiting: 1, state: "active", since: at })]);
}, 30_000);

test("fleet_status feed_lag finds a match past the scan bound and marks a cut scan", async () => {
  // Held: nothing delivers, so the subscription's backlog is exactly what the test logs (a live consumer would move it).
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "needle", filter: { connection: "github", resource: ["needle"], kind: ["pull_request.opened"] } }]));
  const now = new Date("2026-12-10T04:30:00Z");
  const old = new Date(now.getTime() - 20 * 60_000).toISOString();
  // A fresh workspace has no head row until something appends; pin it, and put the test's events well above any startup
  // append so their positions stand alone.
  await w.q("insert into events.heads (workspace_id, position) values ($1, 0) on conflict (workspace_id) do nothing", [w.ws]);
  const base = 1_000_000n;
  const actor = JSON.stringify({ kind: "connector", connection: "github", externalId: "u", attestedOwner: false });
  // The scan bound's own 50,000 earlier same-kind events the selector's resource filter rejects, then the match (as in the
  // review finding): the SQL prefilter skips them, so the match is found without reading them one by one.
  await w.q(
    `insert into events.log (workspace_id, position, source, source_id, kind, actor, body, at)
     select $1, $2::bigint + g, 'github', 'filler-' || g, 'pull_request.opened', $3::jsonb, '{"resource":"other"}'::jsonb, $4::timestamptz from generate_series(1, 50000) g`,
    [w.ws, base.toString(), actor, old],
  );
  await w.q(
    `insert into events.log (workspace_id, position, source, source_id, kind, actor, body, at)
     values ($1, $2, 'github', 'needle-1', 'pull_request.opened', $3::jsonb, '{"resource":"needle"}'::jsonb, $4::timestamptz)`,
    [w.ws, (base + 50001n).toString(), actor, new Date(now.getTime() - 11 * 60_000).toISOString()],
  );
  await w.q("update events.heads set position = $2 where workspace_id = $1", [w.ws, (base + 50001n).toString()]);
  let lists = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(lists.feed_lag.items).toEqual([expect.objectContaining({ reader: "module:watcher:needle", waiting: 1, state: "active", since: new Date(now.getTime() - 11 * 60_000) })]);
  // One more than the budget: the walk stops at 50,000, so the row says its count is a lower bound and keeps the oldest candidate.
  await w.q("delete from events.log where workspace_id = $1 and source_id = 'needle-1'", [w.ws]);
  await w.q(
    `insert into events.log (workspace_id, position, source, source_id, kind, actor, body, at)
     select $1, $2::bigint + g - 1, 'github', 'more-' || g, 'pull_request.opened', $3::jsonb, '{"resource":"needle"}'::jsonb, $4::timestamptz from generate_series(1, 50001) g`,
    [w.ws, (base + 50001n).toString(), actor, old],
  );
  await w.q("update events.heads set position = $2 where workspace_id = $1", [w.ws, (base + 100001n).toString()]);
  lists = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(lists.feed_lag.items).toEqual([expect.objectContaining({ reader: "module:watcher:needle", waiting: 50_000, state: "active", scan: "cut", since: new Date(now.getTime() - 20 * 60_000) })]);
}, 30_000);

test("fleet_status's reject_loops: 5 refusals of one tool on a task, quiet an hour, with nothing let through or said since; review_stalls: a write with the reviewer over 15 minutes", async () => {
  w = await world();
  const b = await w.agent("b");
  const write = async (t: TaskId, state: string, minsAgo: number, tool = "send") => {
    const attempt = String((await w!.q("select id from core.attempts where task_id = $1 limit 1", [t]))[0].id);
    const id = crypto.randomUUID();
    await w!.q(
      `insert into core.writes (workspace_id, id, attempt_id, task_id, agent_id, connection, tool, args, digest, effect_key, authority, state, created_at, updated_at, rules)
       values ($1, $2, $3, $4, $5, 'chat', $6, '{}', 'd', $9, 'owner', $7, now() - make_interval(mins => $8::int), now() - make_interval(mins => $8::int), '{"access":"destructive","review":"destructive","signs":null}')`,
      [w!.ws, id, attempt, t, b, tool, state, minsAgo, `key:${id}`],
    );
  };
  const parked = await quiet(w, b, "parked");
  const moved = await quiet(w, b, "moved on");
  const young = await quiet(w, b, "young");
  for (const t of [parked, moved]) for (const m of [300, 250, 200, 150, 100]) await write(t, "refused", m);
  for (const m of [50, 40, 30, 20, 10]) await write(young, "refused", m);
  // The owner's word on `moved` since its last refusal moves it on.
  await w.q("insert into core.comments (workspace_id, task_id, author, authority, body, at) values ($1, $2, $3, 'owner', 'try another way', now() - interval '60 minutes')", [w.ws, moved, JSON.stringify(w.owner)]);
  const stall = await quiet(w, b, "stall");
  await write(stall, "intent", 20, "post");
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.reject_loops.items).toEqual([expect.objectContaining({ task: await num(w, parked), tool: "chat.send", rejections: 5 })]);
  expect(s.review_stalls.items).toEqual([expect.objectContaining({ task: await num(w, stall), tool: "chat.post", agent: "b" })]);
}, 60_000);

test("the detector's pure rules as legacy had them: spend spike, repeats, ping-pong, cycles and error folding", () => {
  const now = new Date("2026-11-23T12:00:00Z");
  const base: [string, number][] = ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"].map((d) => [d, 20]);
  expect(spendSpike(new Map([...base, ["2026-11-23", 410]]), now)).toEqual({ day: "2026-11-23", spent: 410, avg: 20, n: 4 });
  expect(spendSpike(new Map([...base, ["2026-11-23", 39]]), now)).toBeUndefined();
  // A spike on the day that just ended is still seen after midnight.
  expect(spendSpike(new Map([...base, ["2026-11-22", 90]]), now)?.day).toBe("2026-11-22");
  expect(spendSpike(new Map([["2026-11-22", 3], ["2026-11-23", 400]]), now)).toBeUndefined();
  expect(spendSpike(new Map([["2026-11-20", 1], ["2026-11-21", 1], ["2026-11-22", 1], ["2026-11-23", 9]]), now)).toBeUndefined();
  const at = (m: number) => new Date(now.getTime() - m * 60_000);
  // Three the same way, but the newest over an hour ago: the loop is over.
  expect(repeatedFailures([70, 80, 90].map((m) => ({ number: 1, agent: "a", why: "x", ended_at: at(m) })), now)).toEqual([]);
  // Spread over more than 30 minutes: not a loop.
  expect(repeatedFailures([5, 20, 50].map((m) => ({ number: 1, agent: "a", why: "x", ended_at: at(m) })), now)).toEqual([]);
  // Two agents alternating, but only 4 runs; three agents is not ping-pong.
  expect(pingPong(["a", "b", "a", "b"].map((agent, i) => ({ number: 1, agent, started_at: at(100 - i) })))).toEqual([]);
  expect(pingPong(["a", "b", "c", "a", "b"].map((agent, i) => ({ number: 1, agent, started_at: at(100 - i) })))).toEqual([]);
  expect(blockedCycles([{ task: 1, blocker: 2 }, { task: 2, blocker: 3 }, { task: 3, blocker: 1 }, { task: 4, blocker: 1 }])).toEqual([{ tasks: [1, 2, 3] }]);
  expect(normalizeError("HTTP 503 from api (req 4f3a2b1c9d) on ENG-42")).toBe("http 503 from api (req #) on #");
});

// A legacy Steward fix, pinned: owner-assigned and unowned tasks are not unarmed agent work.
test("pinned: an owner's task untouched for hours is never listed as unarmed agent work", async () => {
  w = await world();
  const t = await w.tx((x) => createTask(x, { title: "the owner's own", body: "", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  await w.q("update core.tasks set updated_at = now() - interval '5 hours' where id = $1", [t]);
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.unarmed.items.map((i) => i.number)).not.toContain(await num(w, t));
}, 30_000);

// A legacy Steward fix, pinned: a routine failing 3 times in a row is raised for the Steward to pause; a paused one is not raised.
test("pinned: a routine whose last 3 runs failed is listed in failing_routines; paused, it is only in paused_routines", async () => {
  w = await world();
  const b = await w.agent("b");
  const sched = (await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, '{\"title\":\"r\"}', '0 * * * *', 'UTC', now() + interval '1 hour', 'm', 'm.brief') returning id", [w.ws, b]))[0].id;
  for (const m of [30, 20, 10]) {
    const t = await quiet(w, b, `brief ${m}`);
    await w.q("update core.tasks set schedule_id = $2 where id = $1", [t, sched]);
    await w.q("update core.attempts set state = 'failed', ended_at = now() - make_interval(mins => $2::int) where task_id = $1", [t, m]);
  }
  expect((await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).failing_routines.items.map((r) => r.routine)).toEqual(["m.brief"]);
  await w.q("update core.schedules set paused = true where id = $1", [sched]);
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect([s.failing_routines.items, s.paused_routines.items.map((r) => r.routine)]).toEqual([[], ["m.brief"]]);
}, 60_000);

test("fleet_status {agent} reads the handbook a page at a time, with the whole memory", async () => {
  w = await world();
  await w.agent("b");
  const handbook = `${"a".repeat(6_000)}${"b".repeat(6_000)}${"c".repeat(100)}`;
  await w.q("update core.agents set handbook = $1 where key = 'b'", [handbook]);
  const read = (from: number) => w!.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "m".repeat(4_000), from }));
  const first = await read(0);
  expect(first?.handbook).toBe(`${"a".repeat(6_000)}\n[cut: 6100 more characters, pass from=6000]`);
  expect(first?.handbook_chars).toBe(12_100);
  expect(first?.memory).toHaveLength(4_000);
  expect((await read(6_000))?.handbook).toBe(`${"b".repeat(6_000)}\n[cut: 100 more characters, pass from=12000]`);
  expect((await read(12_000))?.handbook).toBe("c".repeat(100));
  // An emoji on the boundary stays whole: the page ends before it, and the next page starts with it.
  await w.q("update core.agents set handbook = $1 where key = 'b'", [`${"a".repeat(5_999)}😀tail`]);
  expect((await read(0))?.handbook).toBe(`${"a".repeat(5_999)}\n[cut: 6 more characters, pass from=5999]`);
  expect((await read(5_999))?.handbook).toBe("😀tail");
}, 30_000);

test("the Steward's restored tools are the settler's alone: no other agent is offered them", () => {
  const tools = ["fleet_owner_cards", "coach_due", "coach_record", "owner_tasks_recheck"];
  const offered = (settler: boolean) => coreTools().filter((c) => !c.granted || (settler && c.settler)).map((c) => c.view.tool);
  for (const t of tools) expect([t, offered(true).includes(t), offered(false).includes(t)]).toEqual([t, true, false]);
});

// The recheck's close and cancel hints come from what the modules say of the linked items (linked:state) and the task's own times,
// as legacy computed them from the code host's read: the kernel names no vendor.
const URL12 = "https://github.com/acme/app/pull/12";
const slice = (o: Partial<RecheckSlice["tasks"][number]> = {}): RecheckSlice => ({
  tasks: [{ task: 7, title: "Merge the retry fix", status: "open", idle_days: 3, filed_by: "agent", asked_at: "2026-11-20T10:00:00Z", finishes: "merge", asks: URL12, links: [URL12, "https://example.com/other"], ...o }],
  due: 1,
  stamped_at: "2026-11-23T12:00:00Z",
  owner_accounts: [],
});
const hints = (o: Partial<RecheckSlice["tasks"][number]>, facts: LinkedFact[], unavailable?: string) => recheckRows(slice(o), { items: new Map([[7, facts]]), ...(unavailable ? { unavailable } : {}) });
const fact = (f: Partial<LinkedFact> = {}): LinkedFact => ({ url: URL12, state: "open", ...f });

test("the recheck's close hint: a merge after the ask, or the owner's review the ask accepts at or after it; a close without merge cancels; stale or unknown times decide nothing", () => {
  // Only the addresses a module recognised are shown, the asking one first and marked.
  const open = hints({}, [fact()]);
  expect(open.tasks[0]).toMatchObject({ finishes: "merge", links: [{ url: URL12, state: "open", asks: true }] });
  expect(open.tasks[0]).not.toHaveProperty("close");
  expect(linkedAsks(slice())).toEqual([{ task: 7, links: [URL12, "https://example.com/other"] }]);
  // No module recognised any address: no links, no hint, and nothing about what finishes it.
  expect(hints({}, []).tasks[0]).not.toHaveProperty("links");
  expect(hints({}, [], "github: down").linked_unavailable).toBe("github: down");

  // Merged after the ask closes it; merged before a reopen does not.
  expect(hints({}, [fact({ state: "merged", merged_at: "2026-11-21T09:00:00Z", closed_at: "2026-11-21T09:00:00Z" })]).tasks[0]?.close).toBe(`${URL12} merged 2026-11-21T09:00:00Z`);
  expect(hints({ reopened_at: "2026-11-22T00:00:00Z", asked_at: "2026-11-22T00:00:00Z" }, [fact({ state: "merged", merged_at: "2026-11-21T09:00:00Z" })]).tasks[0]).not.toHaveProperty("close");
  // A merge from before the ask (never reopened) settles nothing: the ask came after it.
  expect(hints({}, [fact({ state: "merged", merged_at: "2026-11-19T09:00:00Z" })]).tasks[0]).not.toHaveProperty("close");
  // The ask time unknown (older than the event history, no reopen known): no time is decisive.
  expect(hints({ asked_at: null }, [fact({ state: "merged", merged_at: "2026-11-21T09:00:00Z" })]).tasks[0]).not.toHaveProperty("close");

  // A review ask takes the owner's latest review of any kind at or after the ask; an approve ask only an approval; a merge ask none.
  const reviews = [{ state: "commented", at: "2026-11-21T10:00:00Z" }, { state: "approved", at: "2026-11-21T08:00:00Z" }];
  expect(hints({ finishes: "review" }, [fact({ reviews })]).tasks[0]?.close).toBe(`${URL12} reviewed by the owner at 2026-11-21T10:00:00Z (commented)`);
  expect(hints({ finishes: "approve" }, [fact({ reviews })]).tasks[0]?.close).toBe(`${URL12} reviewed by the owner at 2026-11-21T08:00:00Z (approved)`);
  expect(hints({ finishes: "approve" }, [fact({ reviews: [reviews[0]!] })]).tasks[0]).not.toHaveProperty("close");
  expect(hints({ finishes: "merge" }, [fact({ reviews })]).tasks[0]).not.toHaveProperty("close");
  expect(hints({ finishes: "review" }, [fact({ reviews: [{ state: "approved", at: "2026-11-19T08:00:00Z" }] })]).tasks[0]).not.toHaveProperty("close");

  // Closed without merging at or after the ask withdraws it, unless the owner's review already settled it; an older close does not.
  expect(hints({}, [fact({ state: "closed", closed_at: "2026-11-21T09:00:00Z" })]).tasks[0]?.cancel).toBe(`${URL12} was closed without merging at 2026-11-21T09:00:00Z`);
  expect(hints({}, [fact({ state: "closed", closed_at: "2026-11-19T09:00:00Z" })]).tasks[0]).not.toHaveProperty("cancel");
  expect(hints({ finishes: "review" }, [fact({ state: "closed", closed_at: "2026-11-21T09:00:00Z", reviews: [{ state: "commented", at: "2026-11-21T08:00:00Z" }] })]).tasks[0]).not.toHaveProperty("cancel");
  // Another linked item is evidence, never the ask: only the `PR:` line's decides.
  expect(hints({}, [fact({ url: "https://github.com/acme/app/pull/13", state: "merged", merged_at: "2026-11-21T09:00:00Z" })]).tasks[0]).not.toHaveProperty("close");
});

test("owner_tasks_recheck lists the owner's accounts as their connections' modules named them", async () => {
  w = await world();
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'github', 'official', 'sha256:t', 'loaded', true)", [w.ws]);
  await w.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, 'github', 'github', '{}', 'connected')", [w.ws]);
  await w.q("insert into core.connection_accounts (workspace_id, connection, account, is_default, identity) values ($1, 'github', 'default', true, 'octo-owner'), ($1, 'github', 'work', false, null)", [w.ws]);
  expect((await w.tx((x) => ownerRecheck(x.tx, x.ws, new Date()))).owner_accounts).toEqual([{ connection: "github", account: "default", identity: "octo-owner", default: true }]);
});

test("fleet_status {agent} carries the agent's run traces, week of spend and owned apps, and keeps some trace when the reply is cut", async () => {
  w = await world();
  const b = await w.agent("b");
  const t = await quiet(w, b, "an errand");
  // A failed run that ended in tool calls (its model outputs have no text) and one that said something.
  await run(w, b, t, { state: "failed", started: 30, ended: 29, why: "the tool refused" });
  await run(w, b, t, { state: "done", started: 20, ended: 19 });
  const attempts = (await w.q("select id, work_item, state from core.attempts where task_id = $1 and started_at > now() - interval '1 day' order by started_at", [t])) as { id: string; work_item: string; state: string }[];
  const [failed, done] = attempts;
  await w.q("insert into core.model_outputs (workspace_id, work_item, step, output) values ($1, $2, 'm1', $3), ($1, $2, 'm2', $4), ($1, $5, 'm1', $6)", [
    w.ws, failed!.work_item, JSON.stringify({ text: "Trying the export." }), JSON.stringify({ tool_calls: [{ name: "x" }] }), done!.work_item, JSON.stringify({ text: "Exported 12 rows." }),
  ]);
  // The runner timed the failed run's shell commands (one still running when it timed out); its result outlives the box.
  let clock = Date.UTC(2026, 11, 10, 9, 0, 0);
  const timed = commandTimes(() => clock);
  const item = (id: string, command: string, extra: object = {}) => ({ id, type: "commandExecution", command, ...extra });
  timed.read({ method: "item/started", params: { item: item("c1", "bun test core") } });
  clock += 300_000;
  timed.read({ method: "item/completed", params: { item: item("c1", "bun test core", { exitCode: 1 }) } });
  timed.read({ method: "item/started", params: { item: item("c2", "git status") } });
  clock += 2_000;
  timed.read({ method: "item/completed", params: { item: item("c2", "git status", { exitCode: 0, durationMs: 2000 }) } });
  timed.read({ method: "item/started", params: { item: item("c3", "bun run ci-local") } });
  clock += 900_000;
  await w.q("insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, state, spec, result) values ($1, 'sbx-t', 'session', $2, $6, $3, $4, 'collected', '{}', $5)", [w.ws, failed!.work_item, b, t, JSON.stringify({ exit: "timeout", commands: timed.slowest() }), failed!.id]);
  await w.q("insert into core.writes (workspace_id, attempt_id, task_id, agent_id, connection, tool, state, args, digest, effect_key, authority) values ($1, $2, $3, $4, 'sheets', 'append', 'refused', '{}', 'd', 'k1', 'owner')", [w.ws, failed!.id, t, b]);
  await w.q("insert into core.spend (workspace_id, attempt_id, effect_key, step, status, cost_usd, model, tokens) values ($1, $2, 'e1', 'model:1', 'settled', 0.25, 'm', $3), ($1, $4, 'e2', 'model:1', 'settled', 0.5, 'm', $3)", [w.ws, failed!.id, JSON.stringify({ input: 100, output: 10 }), done!.id]);
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'm', 'official', 'sha256:t', 'loaded', true)", [w.ws]);
  await w.q("insert into core.apps (workspace_id, name, module, owner, decl) values ($1, 'dash', 'm', 'b', $2), ($1, 'other', 'm', 'someone-else', '{}')", [w.ws, JSON.stringify({ name: "dash", own_repo: "acme/dash", sources: ["github"] })]);
  const read = (memory: string) => w!.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => memory, now: new Date() }));
  const r = await read("- a fact");
  expect(r?.traces.slice(0, 2).map((x) => x.state)).toEqual(["done", "failed"]);
  expect(r?.traces[0]).toMatchObject({ last_words: ["Exported 12 rows."], steps: 1, usd: 0.5 });
  expect(r?.traces[1]).toMatchObject({ why: "the tool refused", failed_writes: ["sheets.append: refused"], last_words: ["Trying the export."], steps: 2, usd: 0.25 });
  expect(r?.traces[1]?.slowest_commands?.map((c) => c.replace(/ at \S+:/, ":"))).toEqual(["900.0s exit none: bun run ci-local", "300.0s exit 1: bun test core", "2.0s exit 0: git status"]);
  expect(r?.traces[0]).not.toHaveProperty("slowest_commands");
  expect(r?.spend.total_usd).toBe(0.75);
  expect(r?.spend.days[0]).toMatchObject({ calls: 2, usd: 0.75 });
  expect(r?.apps).toEqual([{ name: "dash", enabled: true, repo: "acme/dash", sources: ["github"] }]);
  // A full handbook page and a long memory fill the reply: the older runs give way first and a trace of the newest runs stays.
  await w.q("update core.agents set handbook = $1 where key = 'b'", ["h".repeat(7_000)]);
  const full = await read("m".repeat(5_000));
  expect(JSON.stringify(full).length).toBeLessThanOrEqual(14_000);
  expect(full?.traces.length).toBeGreaterThan(0);
  expect(full?.traces[0]).toMatchObject({ state: "done" });
});

test("recheck: a link too long for a module is never sent, an old journaled slice still reads, and a full reply keeps every task and hint", () => {
  // A journaled slice from before links and accounts existed still parses.
  expect(RecheckSlice.parse({ tasks: [{ task: 1, title: "t", status: "open", idle_days: 3, filed_by: "user", asked_at: null }], due: 1 })).toMatchObject({ tasks: [{ finishes: "other", links: [] }], owner_accounts: [] });
  // Many tasks with several items and reviews each: the evidence around a hint gives way, the tasks and the hints stay.
  const many = Array.from({ length: 20 }, (_, i) => ({ task: i + 1, title: "Merge it", status: "open", idle_days: 3, filed_by: "agent", asked_at: "2026-11-20T10:00:00Z", finishes: "merge" as const, asks: `https://h.test/pr/${i}`, links: [`https://h.test/pr/${i}`, `https://h.test/o/${i}a`, `https://h.test/o/${i}b`] }));
  const reviews = Array.from({ length: 2 }, (_, k) => ({ state: `state_${k}`, at: "2026-11-21T10:00:00Z" }));
  const items = new Map(many.map((t) => [t.task, t.links.map((url) => ({ url, state: "merged" as const, merged_at: "2026-11-21T09:00:00Z", reviews: reviews.map((r) => ({ ...r, state: `${r.state}${"x".repeat(40)}` })) }))]));
  const out = recheckRows({ tasks: many, due: 20, stamped_at: "2026-11-23T12:00:00Z", owner_accounts: [] }, { items });
  expect(JSON.stringify(out).length).toBeLessThanOrEqual(14_000);
  expect(out.tasks).toHaveLength(20);
  expect(out.tasks.every((t) => typeof t.close === "string")).toBe(true);
  expect(out.tasks[0]?.links).toHaveLength(3);
  expect(out.tasks[19]?.links?.length).toBe(1);
});

test("the linked read is a journaled step's plain answer, and a skipped task keeps its later check stamp", async () => {
  // The step's answer round-trips through JSON: maps become arrays and back; a source that throws is unavailable, never a thrown step.
  const said = await readLinked(async () => ({ items: new Map([[1, [{ url: "u", state: "open" as const }]]]), unread: new Map([[1, ["v"]]]), skipped: new Map([[2, ["w"]]]) }), [{ task: 1, links: ["u"] }]);
  const back = linkedSaid(JSON.parse(JSON.stringify(said)));
  expect([...back.items]).toEqual([[1, [{ url: "u", state: "open" }]]]);
  expect([...back.unread]).toEqual([[1, ["v"]]]);
  expect([...back.skipped]).toEqual([[2, ["w"]]]);
  const down = linkedSaid(await readLinked(async () => Promise.reject(new Error("host down")), [{ task: 1, links: ["u"] }]));
  expect(down.unavailable).toBe("host down");

  w = await world();
  const t = await w.tx((x) => createTask(x, { title: "Merge it", body: "", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  const n = await num(w, t);
  await w.q("insert into core.owner_rechecks (workspace_id, task_id, checked_at) values ($1, $2, '2026-11-23T12:00:00Z')", [w.ws, t]);
  // Another check stamped the task since this slice did: this slice's retry leaves that newer stamp alone.
  await w.q("update core.owner_rechecks set checked_at = '2026-11-23T18:00:00Z' where task_id = $1", [t]);
  await w.tx((x) => unstampRecheck(x.tx, x.ws, [n], "2026-11-23T12:00:00Z"));
  expect((await w.q("select 1 from core.owner_rechecks where task_id = $1", [t])).length).toBe(1);
  await w.tx((x) => unstampRecheck(x.tx, x.ws, [n], "2026-11-23T18:00:00Z"));
  expect((await w.q("select 1 from core.owner_rechecks where task_id = $1", [t])).length).toBe(0);
});

// The Steward's routines ask the core before they file a run (`only_if: core.fleet_due`): an hour with no list holding rows, and no
// owner task due for the recheck, files none.
test("fleet_due is empty on a quiet fleet and names what holds rows; the routines declare it", async () => {
  w = await world();
  expect(await w.tx((x) => fleetDue(x.tx, x.ws, new Date()))).toEqual({ lists: [], owner_due: 0 });
  const t = await w.tx((x) => createTask(x, { title: "the owner's own", body: "", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  await w.q("update core.tasks set updated_at = now() - interval '5 days' where id = $1", [t]);
  expect(await w.tx((x) => fleetDue(x.tx, x.ws, new Date()))).toEqual({ lists: expect.any(Array), owner_due: 1 });
  const manifest = z.object({ routines: z.record(z.string(), z.object({ only_if: z.unknown().optional() }).loose()) }).loose().parse(Bun.YAML.parse(await Bun.file(new URL("../../modules/fleet-steward/manifest.yaml", import.meta.url)).text()));
  expect(manifest.routines["fleet-check"]?.only_if).toEqual({ tool: "core.fleet_due", nonempty: ["lists"] });
  expect(manifest.routines["owner-triage"]?.only_if).toEqual({ tool: "core.fleet_due", nonempty: ["owner_due"] });
}, 30_000);
