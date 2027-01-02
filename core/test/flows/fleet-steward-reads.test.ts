import { commandTimes } from "../../image/runner/harness-codex.ts";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { z } from "zod";
import { startRouter } from "../../src/conversation/index.ts";
import { append } from "../../src/events/index.ts";
import { AttemptId, TaskId, type AgentId } from "../../src/kinds/index.ts";
import { coreTools } from "../../src/loop/index.ts";
import { NEVER_RUNS } from "../../src/schedule/index.ts";
import { enqueue, linkedSaid, readLinked, unstampRecheck, agentReview, coachDue, createTask, fleetCatalog, fleetDue, fleetStatus, isAgentReviewCursor, linkedAsks, ownerCards, ownerRecheck, recheckRows, recordReview, reviewHistory, syncModuleSubscriptions, RecheckSlice } from "../../src/work/index.ts";
import type { LinkedFact } from "@aidenhq/core-sdk/official";
import { world, type World } from "../fixture.ts";

// The Fleet Steward's reads on the core (the tool audit's Steward rows): the cards that reached the owner, the
// review due list and record, the owner-task recheck, the detector's rules, and the handbook read a page at a time.

let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const NOW = Date.parse("2026-11-23T12:00:00Z");
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
// No router or consumer runs: tests drive the router and delivery state themselves.
const held = () => world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });

/** A run of `agent` on `task` with its own times (minutes ago), outside the scheduler. */
let item = 0;
const run = async (x: World, agent: AgentId, task: TaskId, o: { state: "done" | "failed" | "running"; started: number; ended?: number; why?: string; code?: string }) => {
  const wi = `test:${++item}`;
  await x.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [x.ws, wi, agent, task]);
  await x.q(
    `insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, fence, started_at, ended_at, why, outcome)
     values ($1, $2, $3, $4, $2, $5, 'owner', $6, 1, now() - make_interval(mins => $7::int), case when $8::int is null then null else now() - make_interval(mins => $8::int) end, $9,
       case when $10::text is null then null else jsonb_build_object('kind', 'failed', 'why', $9::text, 'code', $10::text) end)`,
    [x.ws, crypto.randomUUID(), agent, task, wi, o.state, o.started, o.state === "running" ? null : (o.ended ?? o.started), o.why ?? null, o.code ?? null],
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

/** coach_due as the Steward reads it, with first runs, reviews and owner corrections set the way the tables hold them. */
async function coachRig(steward: AgentId) {
  const x = w!;
  const at = (h: number) => new Date(Date.now() - h * 3_600_000);
  const started = async (agent: AgentId, hoursAgo: number) => {
    const t = await quiet(x, agent, `${agent}'s work`);
    await x.q("update core.attempts set started_at = $2 where task_id = $1", [t, at(hoursAgo)]);
    await x.q("update core.agents set first_run_at = $2 where id = $1", [agent, at(hoursAgo)]);
    return t;
  };
  const review = (agent: AgentId, hoursAgo: number, outcome: "reviewed" | "inconclusive" = "reviewed") =>
    x.q("insert into core.agent_reviews (workspace_id, agent_id, attempt_id, by_agent, outcome, findings, at) values ($1, $2, 'r', $3, $4, 0, $5)", [x.ws, agent, steward, outcome, at(hoursAgo)]);
  const correct = async (task: TaskId) => {
    const comment = (await x.q("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, $3, 'owner', 'Not right') returning id", [x.ws, task, JSON.stringify(x.owner)]))[0].id;
    await x.q("insert into core.corrections (workspace_id, task_id, comment_id, body, by_user, at) values ($1, $2, $3, 'not like that', $4, $5)", [x.ws, task, comment, x.ownerId, at(1)]);
  };
  const due = async () => (await x.tx((t) => coachDue(t.tx, t.ws, steward, new Date())));
  return { started, review, correct, due };
}

test("coach_due's list: a new agent every run, daily until day 9, then weekly; an inconclusive review cools down; a correction triggers one reviewed yesterday", async () => {
  w = await world();
  const steward = await w.agent("steward", true);
  const [fresh, young, old, corrected] = [await w.agent("fresh"), await w.agent("young"), await w.agent("old"), await w.agent("corrected")];
  const r = await coachRig(steward);
  await r.started(steward, 30 * 24);
  await r.review(steward, 24);
  await r.started(fresh, 10);
  await r.started(young, 5 * 24);
  const ct = await r.started(corrected, 30 * 24);
  // `old` has no known first run: excluded. Day 5 is daily, so a review 10 hours ago is enough; one 23 hours ago is not.
  await r.review(young, 10);
  await r.review(old, 2, "inconclusive");
  await r.review(corrected, 24);
  await r.correct(ct);
  const first = await r.due();
  expect(first.due.map((d) => [d.agent_key, d.reasons])).toEqual([["fresh", ["new: every run for its first 2 days"]], ["corrected", ["owner correction since the last review (1)"]]]);
  // An inconclusive review holds an agent for 12 hours and never counts as a review.
  await w.q("delete from core.corrections");
  await w.q("delete from core.agent_reviews where agent_id = any($1)", [[young, old]]);
  await r.review(young, 23);
  await r.review(old, 13, "inconclusive");
  const next = await r.due();
  expect(next.due.map((d) => [d.agent_key, d.reasons])).toEqual([["fresh", ["new: every run for its first 2 days"]], ["young", ["new: daily until day 9"]]]);
  expect(next.waiting).toBe(0);
}, 60_000);

test("coach_due skips internal and never-run agents without taking a slot or waiting; a first run starts the new-agent cadence and an older real first run is weekly", async () => {
  w = await world();
  const steward = await w.agent("steward", true);
  const [internal, never, fresh, older, oldest] = [await w.agent("internal"), await w.agent("never"), await w.agent("fresh"), await w.agent("older"), await w.agent("oldest")];
  const r = await coachRig(steward);
  await r.started(steward, 30 * 24);
  await r.review(steward, 24);
  // Internal has a real first run and no review: weekly due if it were a candidate.
  await r.started(internal, 30 * 24);
  await w.q("update core.agents set internal = true where id = $1", [internal]);
  // Never has no first run; an inconclusive record past the cooldown would otherwise make it weekly due.
  await r.review(never, 13, "inconclusive");
  // Three candidates fill the 3 slots: two older agents with real first runs (weekly) and one new agent.
  await r.started(older, 30 * 24);
  await r.review(older, 8 * 24);
  await r.started(oldest, 30 * 24);
  await r.review(oldest, 10 * 24);
  await r.started(fresh, 10);
  const first = await r.due();
  expect(first.due.map((d) => [d.agent_key, d.reasons])).toEqual([
    ["oldest", ["weekly: last review over 7 days ago"]],
    ["fresh", ["new: every run for its first 2 days"]],
    ["older", ["weekly: last review over 7 days ago"]],
  ]);
  expect(first.waiting).toBe(0);
  // A first run brings the once-never-run agent into the new-agent cadence.
  await r.started(never, 1);
  const second = await r.due();
  expect(second.due.map((d) => [d.agent_key, d.reasons])).toEqual([
    ["oldest", ["weekly: last review over 7 days ago"]],
    ["fresh", ["new: every run for its first 2 days"]],
    ["never", ["new: every run for its first 2 days"]],
  ]);
  expect(second.waiting).toBe(1);
  // Retention deleting every attempt row does not make a previously run agent look never-run.
  await w.q("delete from core.attempts where agent_id = $1", [oldest]);
  const third = await r.due();
  expect(third.due.map((d) => [d.agent_key, d.reasons])).toEqual([
    ["oldest", ["weekly: last review over 7 days ago"]],
    ["fresh", ["new: every run for its first 2 days"]],
    ["never", ["new: every run for its first 2 days"]],
  ]);
  expect(third.waiting).toBe(1);
}, 60_000);

test("coach_due takes at most 3: the oldest weekly review first, then the triggered ones; the rest wait", async () => {
  w = await world();
  const steward = await w.agent("steward", true);
  const [w1, w2, t1, t2, n] = [await w.agent("w1"), await w.agent("w2"), await w.agent("t1"), await w.agent("t2"), await w.agent("n")];
  const r = await coachRig(steward);
  await r.started(steward, 30 * 24);
  await r.review(steward, 24);
  for (const a of [w1, w2, t1, t2]) await r.started(a, 30 * 24);
  const [t1t, t2t] = (await w.q("select task_id from core.attempts where agent_id = any($1) order by agent_id", [[t1, t2]])).map((x) => TaskId.parse(x.task_id));
  await r.started(n, 1);
  await r.review(w1, 24 * 9);
  await r.review(w2, 24 * 8);
  await r.review(t1, 24);
  await r.review(t2, 24);
  await r.correct(t1t!);
  await r.correct(t2t!);
  const all = await r.due();
  expect(all.due.map((d) => d.agent_key)).toHaveLength(3);
  expect(all.due[0]?.agent_key).toBe("w1");
  expect(all.waiting).toBe(2);
}, 60_000);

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
  // Not loops: three the same way but the newest over an hour ago, three spread over 45 minutes; not ping-pong: only 4 runs, or three agents.
  const c = await w.agent("c");
  const over = await quiet(w, b, "ended long ago");
  for (const m of [70, 80, 90]) await run(w, b, over, { state: "failed", started: m + 1, ended: m, why: "gone" });
  const spread = await quiet(w, b, "spread out");
  for (const m of [5, 20, 50]) await run(w, b, spread, { state: "failed", started: m + 1, ended: m, why: "gone" });
  const four = await quiet(w, a, "four runs");
  for (const [i, ag] of [a, b, a, b].entries()) await run(w, ag, four, { state: "done", started: 300 - i * 50, ended: 299 - i * 50 });
  const three = await quiet(w, a, "three agents");
  for (const [i, ag] of [a, b, c, a, b].entries()) await run(w, ag, three, { state: "done", started: 300 - i * 50, ended: 299 - i * 50 });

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

test("fleet detectors group failures by a specific end code, not the variable reason text", async () => {
  w = await world();
  const a = await w.agent("a");
  const b = await w.agent("b");
  const steward = await w.agent("steward", true);
  const leak = (n: number) => `wrote a tool call as text instead of making it (provider chatgpt, model other/model, effort low): <｜DSML｜ calls id="${n}">`;
  // One task leaking different text three times is one repeated failure, and three tasks leaking is one shared failure.
  const repeated = await quiet(w, a, "markup repeat");
  for (const m of [55, 45, 35]) await run(w, a, repeated, { state: "failed", started: m + 1, ended: m, why: leak(m), code: "text_as_call" });
  const shared = [await quiet(w, b, "markup shared 1"), await quiet(w, b, "markup shared 2"), await quiet(w, b, "markup shared 3")];
  for (const [i, t] of shared.entries()) await run(w, b, t, { state: "failed", started: 6 + i, ended: 5 + i, why: leak(10 + i), code: "text_as_call" });
  // Generic codes keep grouping by their words: different reasons on one task or across tasks stay apart, equal ones still repeat.
  const generic = await quiet(w, a, "generic repeat");
  for (const m of [40, 30, 20]) await run(w, a, generic, { state: "failed", started: m + 1, ended: m, why: `different failure ${m}`, code: "failed" });
  const genericSame = await quiet(w, a, "generic same");
  for (const m of [45, 35, 25]) await run(w, a, genericSame, { state: "failed", started: m + 1, ended: m, why: "same words", code: "failed" });
  const other = [await quiet(w, b, "generic 1"), await quiet(w, b, "generic 2"), await quiet(w, b, "generic 3")];
  for (const [i, t] of other.entries()) await run(w, b, t, { state: "failed", started: 6 + i, ended: 5 + i, why: ["disk full", "permission denied", "network down"][i] ?? "other", code: "failed" });

  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.repeat_failures.items).toHaveLength(2);
  expect(s.repeat_failures.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ task: await num(w, repeated), agent: "a", ending: leak(35), runs: 3 }),
    expect.objectContaining({ task: await num(w, genericSame), agent: "a", ending: "same words", runs: 3 }),
  ]));
  expect(s.shared_failures.items).toEqual([expect.objectContaining({ why: expect.stringContaining("wrote a tool call as text"), count: 3, tasks: await Promise.all(shared.map((t) => num(w!, t))) })]);
  const due = await w.tx((x) => coachDue(x.tx, x.ws, steward, new Date()));
  expect(due.due.find((d) => d.agent_key === "a")?.reasons.join(" ")).toContain(`repeat:#${await num(w, repeated)}`);
  expect(due.due.find((d) => d.agent_key === "b")?.reasons.join(" ")).not.toContain("repeat:#");
}, 60_000);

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
  expect(s.dead_events.items.map((r) => [r.subject, r.outcome, r.count])).toEqual([["subscription:s3", "refused", 1], ["github:acct:feed:o/r", "invalid_item", 1], ["subscription:s1", "poison", 1]]);
  // One row per subject and outcome: a second poisoned event of s1 counts.
  await d("subscription", "subscription:s1", "poison", "29 days");
  expect((await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()))).dead_events.items.find((r) => r.subject === "subscription:s1")).toMatchObject({ outcome: "poison", count: 2, why: "boom" });
  // A routine subscription stopped behind a retention gap is listed from the gap; one reading is not (the consumer keeps a
  // live one at the head, so its lag rule is the same read: the oldest unread event's age).
  const a = await w.agent("a");
  await w.q("insert into core.subscriptions (workspace_id, agent_id, owner_kind, routine, state) values ($1, $2, 'agent', 'a.stopped', 'behind'), ($1, $2, 'agent', 'a.reading', 'active')", [w.ws, a]);
  const stopped = String((await w.q("select id from core.subscriptions where routine = 'a.stopped'"))[0].id);
  await d("subscription", `subscription:${stopped}`, "window_expired", "20 minutes");
  const later = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(later.routine_lag.items.map((r) => [r.routine, r.state])).toEqual([["a.stopped", "behind"]]);
}, 60_000);

test("fleet_status's dead_events caps at the 20 groups with the newest occurrence, keeping each group's since and summed count", async () => {
  w = await world();
  const now = new Date("2026-12-10T04:30:00Z");
  const HOUR_MS = 3_600_000;
  const at = (msAgo: number) => new Date(now.getTime() - msAgo);
  const d = (subject: string, outcome: string, when: Date, why: string) =>
    w!.q(
      `insert into core.dispositions (workspace_id, subject_kind, subject, position, outcome, why, at, resolved_at) values ($1, 'subscription', $2, 42, $3, $4, $5, null)`,
      [w!.ws, subject, outcome, why, when],
    );
  // 21 groups at distinct ages, plus one whose condition began 50 days ago and occurred again 5 minutes ago.
  for (let i = 1; i <= 21; i++) await d(`subscription:g${i}`, "poison", at(i * HOUR_MS), "boom");
  await d("subscription:revived", "poison", at(50 * 24 * HOUR_MS), "old");
  await d("subscription:revived", "poison", at(5 * 60_000), "new");
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.dead_events.more).toBe(true);
  expect(s.dead_events.items).toHaveLength(20);
  const subjects = s.dead_events.items.map((r) => r.subject);
  expect(subjects).toEqual(["subscription:revived", ...Array.from({ length: 19 }, (_, i) => `subscription:g${i + 1}`)]);
  expect(subjects).not.toContain("subscription:g21");
  expect(s.dead_events.items[0]).toEqual({ subject: "subscription:revived", reader: null, outcome: "poison", count: 2, why: "new", since: at(50 * 24 * HOUR_MS), newest: at(5 * 60_000) });
}, 60_000);

test("fleet_status.queued waits for the scheduler's due prefix instead of reporting p.due_at", async () => {
  w = await held();
  const a = await w.agent("a");
  const task = await w.tx((x) => createTask(x, { title: "Batched routine", assignee: { agent: a }, by: w!.owner, authority: "owner", quiet: true }));
  const n = await num(w, task);
  w.clock.frozenAt = Date.parse("2026-12-18T13:07Z");
  const add = (key: string, due: string) =>
    w!.tx((x) =>
      enqueue(x, {
        agent: a,
        task,
        key,
        due: new Date(due),
        input: { sender: w!.owner, authority: "owner", body: { kind: "comment", body: key } },
      }),
    );
  await add("batched", "2026-12-18T15:00Z");
  await add("due-now", "2026-12-18T13:07Z");
  const p = await w.pending(a, task);
  expect([String(p?.revision), String(p?.acked), p?.live_run, new Date(String(p?.due_at)).toISOString()]).toEqual(["2", "0", null, "2026-12-18T13:07:00.000Z"]);
  const queued = async (at: string) => (await w!.tx((x) => fleetStatus(x.tx, x.ws, new Date(at)))).queued.items;
  expect(await queued("2026-12-18T14:07:01Z")).toEqual([]);
  expect(await queued("2026-12-18T16:01Z")).toEqual([
    { number: n, title: "Batched routine", agent: "a", agent_enabled: true, since: new Date("2026-12-18T15:00Z") },
  ]);
});

test("fleet_status.queued ignores a held NEVER_RUNS input in both the due prefix and since", async () => {
  w = await held();
  const a = await w.agent("a");
  const task = await w.tx((x) => createTask(x, { title: "Held then due", assignee: { agent: a }, by: w!.owner, authority: "owner", quiet: true }));
  const n = await num(w, task);
  w.clock.frozenAt = Date.parse("2026-12-18T12:00Z");
  const add = (key: string, due: Date) =>
    w!.tx((x) =>
      enqueue(x, {
        agent: a,
        task,
        key,
        due,
        input: { sender: w!.owner, authority: "owner", body: { kind: "comment", body: key } },
      }),
    );
  await add("held", NEVER_RUNS);
  await add("later", new Date("2026-12-18T13:00Z"));
  expect((await w.tx((x) => fleetStatus(x.tx, x.ws, new Date("2026-12-18T14:01Z")))).queued.items).toEqual([
    { number: n, title: "Held then due", agent: "a", agent_enabled: true, since: new Date("2026-12-18T13:00Z") },
  ]);
});

test("fleet_status.queued dates a failed item's due prefix from the blocking revisions inside the item", async () => {
  w = await held();
  const a = await w.agent("a");
  const task = await w.tx((x) => createTask(x, { title: "Failed then due", assignee: { agent: a }, by: w!.owner, authority: "owner", quiet: true }));
  const n = await num(w, task);
  const item = `work:${a}:${task}:1`;
  w.clock.frozenAt = Date.parse("2026-12-18T12:00Z");
  await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 2, $2)", [w.ws, item, a, task]);
  await w.q("insert into core.pending (workspace_id, agent_id, task_id, revision, acked, failed_rev, item, due_at) values ($1, $2, $3, 2, 0, 2, $4, '2026-12-18T12:00Z')", [w.ws, a, task, item]);
  for (const revision of [1, 2]) {
    await w.q(
      `insert into core.inputs (workspace_id, agent_id, task_id, revision, key, sender, authority, body, due_at)
       values ($1, $2, $3, $4, $5, $6, 'owner', $7, '2026-12-18T12:00Z')`,
      [w.ws, a, task, revision, `in-item-${revision}`, JSON.stringify(w.owner), JSON.stringify({ kind: "comment", body: `in item ${revision}` })],
    );
  }
  // The clock moved back after the failure, so the item's inputs are also in the future when a new input arrives due now.
  w.clock.frozenAt = Date.parse("2026-12-18T11:00Z");
  await w.tx((x) =>
    enqueue(x, {
      agent: a,
      task,
      key: "new",
      due: new Date("2026-12-18T11:00Z"),
      hold: true,
      input: { sender: w!.owner, authority: "owner", body: { kind: "comment", body: "new" } },
    }),
  );
  await w.tx((x) =>
    enqueue(x, {
      agent: a,
      task,
      key: "later",
      due: new Date("2026-12-18T12:45Z"),
      hold: true,
      input: { sender: w!.owner, authority: "owner", body: { kind: "comment", body: "later" } },
    }),
  );
  const queued = async (at: string) => (await w!.tx((x) => fleetStatus(x.tx, x.ws, new Date(at)))).queued.items;
  expect(await queued("2026-12-18T12:30Z")).toEqual([]);
  expect(await queued("2026-12-18T13:01Z")).toEqual([
    { number: n, title: "Failed then due", agent: "a", agent_enabled: true, since: new Date("2026-12-18T12:00Z") },
  ]);
});
test("fleet_status feed_lag: a module subscription whose events have waited over 10 minutes and one retention overtook are listed; a current one is quiet", async () => {
  w = await held();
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
  w = await held();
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
  w = await held();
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

test("fleet_status feed_lag counts waiting on the delivery clock: writers open later than boot, host sleeps excluded, and stale heartbeats capped", async () => {
  // Held: no scheduler writes its own heartbeat over the fixture's.
  w = await world({ reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  await w.tx((x) =>
    syncModuleSubscriptions(x.tx, x.ws, "watcher", [
      { handler: "on_old", filter: { connection: "github", resource: ["old"], kind: ["pull_request.opened"] } },
      { handler: "on_behind", filter: { connection: "github", resource: ["behind"], kind: ["pull_request.opened"] } },
    ]),
  );
  const now = new Date("2026-12-10T04:30:00Z");
  const old = new Date(now.getTime() - 15 * 60_000);
  await w.tx((x) => append(x.tx, x.ws, { source: "github", sourceId: "old-1", kind: "pull_request.opened", actor: { kind: "connector", connection: "github", externalId: "u", attestedOwner: false }, body: { resource: "old", id: "old-1" }, at: old }));
  // Retention took events this subscription never read: it stopped, and the row stays until a resync.
  const behind = String((await w.q("select id from core.subscriptions where module = 'watcher' and handler = 'on_behind'"))[0]?.id);
  await w.q("update core.subscriptions set state = 'behind' where id = $1", [behind]);
  await w.q("insert into core.dispositions (workspace_id, subject_kind, subject, outcome, why, at) values ($1, 'subscription', $2, 'window_expired', 'retention removed events this subscription had not read', $3)", [w.ws, `subscription:${behind}`, new Date(now.getTime() - 30 * 60_000)]);
  const beat = (o: { at?: Date; boot: Date; writers?: Date | null; suspends?: { at: Date; ms: number }[] }) =>
    w!.q(
      `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at) values ($1, $2, $3, 0, $4::jsonb, $5)
       on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events, writers_at = excluded.writers_at`,
      [w!.ws, o.at ?? now, o.boot, JSON.stringify((o.suspends ?? []).map((s) => ({ at: s.at.toISOString(), kind: "suspend", ms: s.ms }))), o.writers === undefined ? o.boot : o.writers],
    );
  const behindRow = { subscription: expect.any(String), reader: "module:watcher:on_behind", connection: "github", position: expect.any(String), waiting: 0, state: "behind" as const, since: new Date(now.getTime() - 30 * 60_000) };
  const oldRow = (since: Date) => ({ subscription: expect.any(String), reader: "module:watcher:on_old", connection: "github", position: expect.any(String), waiting: 1, state: "active" as const, since });
  // No heartbeat row: the old wall-clock rule lists the 15-minute-old event.
  let s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([behindRow, oldRow(old)]);
  // A heartbeat row from an older kernel (no writers_at) falls back to its recorded boot.
  await beat({ boot: new Date(now.getTime() - 5 * 60_000), writers: null });
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([behindRow]);
  await beat({ boot: new Date(now.getTime() - 11 * 60_000), writers: null });
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([behindRow, oldRow(new Date(now.getTime() - 11 * 60_000))]);
  // Booted 25 minutes ago but held behind the reopen gate until 5 minutes ago: only the time since writers opened counts.
  await beat({ boot: new Date(now.getTime() - 25 * 60_000), writers: new Date(now.getTime() - 5 * 60_000) });
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([behindRow]);
  await beat({ boot: new Date(now.getTime() - 25 * 60_000), writers: new Date(now.getTime() - 11 * 60_000) });
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([behindRow, oldRow(new Date(now.getTime() - 11 * 60_000))]);
  // A heartbeat from after the read (a clock set back): no time to measure, so the old rule applies.
  await beat({ boot: new Date(now.getTime() + 5 * 60_000) });
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([behindRow, oldRow(old)]);
  // A clock set back left the heartbeat and a suspend mark after the read: the future mark must not hide the wait.
  const ahead = new Date(now.getTime() + 5 * 60_000);
  await beat({ at: ahead, boot: new Date(now.getTime() - 20 * 60_000), writers: new Date(now.getTime() - 20 * 60_000), suspends: [{ at: ahead, ms: 20 * 60_000 }] });
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([behindRow, oldRow(old)]);
  // Two host sleeps between arrival (15 minutes ago) and now leave 7 minutes of delivery uptime: quiet.
  const open = new Date(now.getTime() - 25 * 60_000);
  const sleeps = [{ at: new Date(now.getTime() - 12 * 60_000), ms: 3 * 60_000 }, { at: now, ms: 5 * 60_000 }];
  await beat({ boot: open, writers: open, suspends: sleeps });
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([behindRow]);
  // Four minutes of uptime later: 11 minutes of delivery uptime, reported from the shifted start.
  const later = new Date(now.getTime() + 4 * 60_000);
  await beat({ at: later, boot: open, writers: open, suspends: sleeps });
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, later));
  expect(s.feed_lag.items).toEqual([behindRow, oldRow(new Date(later.getTime() - 11 * 60_000))]);
}, 30_000);

test("fleet_status router_lag ages the router's own backlog on the delivery clock and does not mark a module feed_lag", async () => {
  w = await held();
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_old", filter: { connection: "github", resource: ["old"], kind: ["pull_request.opened"] } }]));
  await w.q("insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', 0)", [w.ws]);
  const now = new Date("2026-12-10T04:30:00Z");
  const at = new Date(now.getTime() - 20 * 60_000);
  await w.tx((x) => append(x.tx, x.ws, { source: "github", sourceId: "old-1", kind: "pull_request.opened", actor: { kind: "connector", connection: "github", externalId: "u", attestedOwner: false }, body: { resource: "old", id: "old-1" }, at }));
  // The receipt records when the event was appended (its own `at` is backdated).
  await w.q("update events.keys set at = $4 where workspace_id = $1 and source = $2 and source_id = $3", [w.ws, "github", "old-1", at]);
  const beat = (writers: Date) =>
    w!.q(
      `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at) values ($1, $2, $3, 0, '[]'::jsonb, $4)
       on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events, writers_at = excluded.writers_at`,
      [w!.ws, now, writers, writers],
    );
  // Five minutes of delivery uptime with the event unrouted: not over ten yet.
  await beat(new Date(now.getTime() - 5 * 60_000));
  let s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect([s.feed_lag.items, s.router_lag.items]).toEqual([[], []]);
  // Eleven minutes: the router is listed from the append time, aged on the delivery clock; no module is behind.
  await beat(new Date(now.getTime() - 11 * 60_000));
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([]);
  expect(s.router_lag.items).toEqual([{ position: "0", ahead: 1, oldest: at, age_ms: 11 * 60_000 }]);
  // Retention removed positions 1 and 2 ahead of the router: only the surviving event counts, not the watermark gap.
  await w.q("update events.log set position = 3 where workspace_id = $1 and position = 1", [w.ws]);
  await w.q("update events.heads set position = 3, pruned_through = 2 where workspace_id = $1", [w.ws]);
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.router_lag.items).toEqual([{ position: "0", ahead: 1, oldest: at, age_ms: 11 * 60_000 }]);
}, 30_000);

test("fleet_status router_lag ages a backdated event from when it was appended, not when it happened", async () => {
  w = await held();
  await w.q("insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', 0)", [w.ws]);
  const now = new Date("2026-12-10T04:30:00Z");
  const happened = new Date(now.getTime() - 2 * 60 * 60_000);
  await w.tx((x) =>
    append(x.tx, x.ws, {
      source: "github",
      sourceId: "old-1",
      kind: "pull_request.opened",
      actor: { kind: "connector", connection: "github", externalId: "u", attestedOwner: false },
      body: { resource: "old", id: "old-1" },
      at: happened,
    }),
  );
  // The event happened two hours ago but was appended now, with the kernel already up an hour.
  await w.q("update events.keys set at = $4 where workspace_id = $1 and source = $2 and source_id = $3", [w.ws, "github", "old-1", now]);
  await w.q(
    `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at) values ($1, $2, $3, 0, '[]'::jsonb, $4)
     on conflict (workspace_id) do update set at = excluded.at, boot = excluded.boot, uptime_ms = excluded.uptime_ms, events = excluded.events, writers_at = excluded.writers_at`,
    [w.ws, now, new Date(now.getTime() - 60 * 60_000), new Date(now.getTime() - 60 * 60_000)],
  );
  let s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.router_lag.items).toEqual([]);
  // Eleven minutes of delivery uptime later it has genuinely waited unrouted, aged from the append.
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date(now.getTime() + 11 * 60_000)));
  expect(s.router_lag.items).toEqual([{ position: "0", ahead: 1, oldest: now, age_ms: 11 * 60_000 }]);
}, 30_000);

test("fleet_status feed_lag starts waiting when the router makes an event readable, not when it was appended", async () => {
  w = await held();
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_old", filter: { connection: "github", resource: ["old"], kind: ["pull_request.opened"] } }]));
  await w.q("insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', 0)", [w.ws]);
  const now = new Date("2026-12-10T04:30:00Z");
  const at = new Date(now.getTime() - 20 * 60_000);
  await w.tx((x) => append(x.tx, x.ws, { source: "github", sourceId: "old-1", kind: "pull_request.opened", actor: { kind: "connector", connection: "github", externalId: "u", attestedOwner: false }, body: { resource: "old", id: "old-1" }, at }));
  // The router catches up now: the event was appended twenty minutes ago but is readable only from now.
  w.clock.frozenAt = now.getTime();
  const router = startRouter({ ...w.core.work, store: w.core.store, summonOf: () => undefined, summonsOn: async () => true, signature: () => "" });
  await router.pass();
  let s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect([s.feed_lag.items, s.router_lag.items]).toEqual([[], []]);
  // Eleven minutes after routing, still unread: the lag starts when it became readable.
  const later = new Date(now.getTime() + 11 * 60_000);
  s = await w.tx((x) => fleetStatus(x.tx, x.ws, later));
  expect(s.router_lag.items).toEqual([]);
  expect(s.feed_lag.items).toEqual([expect.objectContaining({ reader: "module:watcher:on_old", waiting: 1, state: "active", since: now })]);
}, 30_000);

test("fleet_status feed_lag uses a bulk reach range for every position it covers and falls back to append time outside it", async () => {
  w = await held();
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_old", filter: { connection: "github", resource: ["old"], kind: ["pull_request.opened"] } }]));
  const now = new Date("2026-12-10T04:30:00Z");
  const actor = { kind: "connector", connection: "github", externalId: "u", attestedOwner: false } as const;
  for (const [i, mins] of [5, 20, 20].entries())
    await w.tx((x) =>
      append(x.tx, x.ws, { source: "github", sourceId: `old-${i + 1}`, kind: "pull_request.opened", actor, body: { resource: "old", id: `old-${i + 1}` }, at: new Date(now.getTime() - mins * 60_000) }),
    );
  // The router is at the head; one range covers positions 2 and 3, and position 1 has no reach row (fallback to append time).
  await w.q("insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', 3)", [w.ws]);
  await w.q("insert into core.event_reach (workspace_id, after_position, through_position, reached_at) values ($1, 1, 3, $2)", [w.ws, new Date(now.getTime() - 11 * 60_000)]);
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, now));
  expect(s.feed_lag.items).toEqual([expect.objectContaining({ reader: "module:watcher:on_old", waiting: 3, since: new Date(now.getTime() - 11 * 60_000) })]);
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

test("fleet_status's spend_spike: a day over twice the average of the prior priced days, once 3 exist and past the floor; yesterday is still seen after midnight", async () => {
  w = await world();
  const now = new Date("2026-11-23T12:00:00Z");
  const spend = (day: string, usd: number) => w!.q("insert into core.spend (workspace_id, effect_key, step, status, cost_usd, at) values ($1, $2, 's', 'settled', $3, $4)", [w!.ws, `k-${day}`, usd, new Date(`${day}T10:00:00Z`)]);
  const spike = async () => (await w!.tx((x) => fleetStatus(x.tx, x.ws, now))).spend_spike.items;
  for (const d of ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]) await spend(d, 20);
  await spend("2026-11-23", 39);
  expect(await spike()).toEqual([]);
  await spend("2026-11-23", 371);
  expect(await spike()).toEqual([expect.objectContaining({ day: "2026-11-23", usd: 410, average_usd: 20, days: 4 })]);
  await w.q("delete from core.spend where effect_key = 'k-2026-11-23'");
  await spend("2026-11-22", 90);
  expect((await spike())[0]?.day).toBe("2026-11-22");
  // Under 3 priced days before it: no baseline.
  await w.q("delete from core.spend where effect_key not in ('k-2026-11-19', 'k-2026-11-18', 'k-2026-11-22')");
  expect(await spike()).toEqual([]);
}, 60_000);

// A Steward fix, pinned: owner-assigned and unowned tasks are not unarmed agent work.
test("pinned: an owner's task untouched for hours is never listed as unarmed agent work", async () => {
  w = await world();
  const t = await w.tx((x) => createTask(x, { title: "the owner's own", body: "", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  await w.q("update core.tasks set updated_at = now() - interval '5 hours' where id = $1", [t]);
  const s = await w.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
  expect(s.unarmed.items.map((i) => i.number)).not.toContain(await num(w, t));
}, 30_000);

// A Steward fix, pinned: a routine failing 3 times in a row is raised for the Steward to pause; a paused one is not raised.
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

// Pinned: runs the machinery ended (a lost box, a memory kill: code `lost`) keep their rows and why, but are no failure
// of the agent's: no failing agent, no failing routine and no health flag; the same runs failing through the agent raise all three.
test("pinned: runs the machinery ended raise no failing agent, failing routine or health flag; the agent's own failures do", async () => {
  w = await world();
  const steward = await w.agent("steward", true);
  const b = await w.agent("b");
  const sched = (await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, '{\"title\":\"r\"}', '0 * * * *', 'UTC', now() + interval '1 hour', 'm', 'm.sweep') returning id", [w.ws, b]))[0].id;
  const t = await quiet(w, b, "sweep");
  const reviewer = await quiet(w, steward, "Agent Coach: review");
  await w.q("update core.tasks set schedule_id = $2 where id = $1", [t, sched]);
  await w.q("update core.attempts set started_at = '2026-01-01T00:00:00Z' where task_id = any($1)", [[t, reviewer]]);
  const attempt = String((await w.q("select id from core.attempts where task_id = $1 limit 1", [reviewer]))[0].id);
  await w.tx((x) => recordReview(x.tx, x.ws, { agent: steward, attempt }, { agent_key: "b", outcome: "reviewed", findings: 0, filed: [], note: "fine" }));
  await w.q("update core.agent_reviews set at = now() - interval '2 hours'");
  const why = "the run's computer ran out of memory: oom";
  for (const m of [30, 20, 10]) await run(w, b, t, { state: "failed", started: m + 1, ended: m, why });
  const coded = (code: string) => w!.q("update core.attempts set outcome = jsonb_build_object('kind', 'failed', 'why', why, 'code', $2::text) where task_id = $1 and state = 'failed'", [t, code]);
  const read = async () => {
    const s = await w!.tx((x) => fleetStatus(x.tx, x.ws, new Date()));
    const due = await w!.tx((x) => coachDue(x.tx, x.ws, steward, new Date()));
    return { agents: s.failing_agents.items.map((a) => a.name), routines: s.failing_routines.items.map((r) => r.routine), flagged: due.due.find((d) => d.agent_key === "b")?.reasons ?? [] };
  };
  await coded("lost");
  expect(await read()).toEqual({ agents: [], routines: [], flagged: [] });
  expect(await w.q("select count(*)::int as n from core.attempts where task_id = $1 and state = 'failed' and why = $2", [t, why])).toEqual([{ n: 3 }]);
  // Nor is a try the work went on from by itself.
  await coded("harness_failed");
  await w.q("update core.attempts set outcome = outcome || '{\"retried\":true}' where task_id = $1 and state = 'failed'", [t]);
  expect(await read()).toEqual({ agents: [], routines: [], flagged: [] });
  await coded("harness_failed");
  expect(await read()).toEqual({ agents: ["b"], routines: ["m.sweep"], flagged: [`health flag changed since the last review: failing, repeat:#${await num(w, t)}`] });
}, 60_000);

test("fleet_status {agent} reports its module state and who turned it off; a hand-made agent has no module", async () => {
  w = await world();
  const chief = await w.agent("chief");
  await w.agent("b", false, "m");
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, 'm', 'official', 'sha256:t', 'loaded', true)", [w.ws]);
  const read = (key: string) => w!.tx((x) => agentReview(x.tx, x.ws, key, { memory: async () => "" }));
  expect((await read("b"))?.module).toEqual({ name: "m", enabled: true, enabled_by: "default" });
  // The chief turns the module off: an agent review sees it off and who turned it off.
  const saved = await w.core.settings.save(w.ws, {
    changes: [{ subject: { kind: "module", module: "m" }, value: { on: false }, base: 0 }],
    by: { kind: "agent", agent: chief, attempt: AttemptId.parse(crypto.randomUUID()) },
    authority: "external",
    via: "agent",
  });
  expect(saved).toHaveProperty("revision");
  expect((await read("b"))?.module).toEqual({ name: "m", enabled: false, enabled_by: expect.stringContaining("agent chief via agent at ") });
  // A hand-made agent has no module.
  await w.agent("hand");
  expect((await read("hand"))?.module).toBeNull();
});

test("fleet_status {agent} and fleet_catalog name the agent that turned a module off, not a later source-only or no-op save", async () => {
  w = await world();
  const chief = await w.agent("chief");
  const other = await w.agent("other");
  await w.agent("b", false, "m");
  const pin = (sha: string) => ({ repo: "acme/instance", path: "modules/m", sha, digest: `sha256:${"d".repeat(64)}` });
  await w.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled, source) values ($1, 'm', 'local', 'sha256:t', 'loaded', true, $2)", [w.ws, pin("a".repeat(40))]);
  const save = (value: unknown, base: number, by: { kind: "agent"; agent: AgentId; attempt: AttemptId } | { kind: "system" }, via: "agent" | "import") =>
    w!.core.settings.save(w!.ws, { changes: [{ subject: { kind: "module", module: "m" }, value, base }], by, authority: by.kind === "system" ? "owner" : "external", via });
  // The chief turns the module off.
  const off = await save({ on: false, source: pin("a".repeat(40)) }, 0, { kind: "agent", agent: chief, attempt: AttemptId.parse(crypto.randomUUID()) }, "agent");
  expect(off).toHaveProperty("revision");
  // The system repins the local module while it is off (as `pinLocal` saves it: via import): the source moves, `on` stays off.
  const repin = await save({ on: false, source: pin("b".repeat(40)) }, 1, { kind: "system" }, "import");
  expect(repin).toHaveProperty("revision");
  // Another agent saving the same off value does not take over the shutdown either.
  const noop = await save({ on: false, source: pin("b".repeat(40)) }, 2, { kind: "agent", agent: other, attempt: AttemptId.parse(crypto.randomUUID()) }, "agent");
  expect(noop).toHaveProperty("revision");
  const review = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "" }));
  expect(review?.module).toEqual({ name: "m", enabled: false, enabled_by: expect.stringContaining("agent chief via agent at ") });
  const catalog = await w.tx((x) => fleetCatalog(x.tx, x.ws));
  expect(catalog.modules.find((m) => m.name === "m")?.enabled_by).toContain("agent chief via agent at ");
});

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
  // Fixed fields that push the reply over its cap shorten the handbook page, and its cursor names the exact next character.
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, a.id, 'conn-' || g, 'tool-' || g from core.agents a cross join generate_series(1, 200) g where a.key = 'b'", [w.ws]);
  const shortened = await read(0);
  const [handbookText = "", handbookCut = ""] = shortened?.handbook.split("\n[cut: ") ?? [];
  expect(handbookText.length).toBeLessThan(6_000);
  expect(handbookCut).toBe(`${handbook.length - handbookText.length} more characters, pass from=${handbookText.length}]`);
  expect(JSON.stringify(shortened).length).toBeLessThanOrEqual(14_000);
  await w.q("delete from core.grants where connection like 'conn-%'");
  // An emoji on the boundary stays whole: the page ends before it, and the next page starts with it.
  await w.q("update core.agents set handbook = $1 where key = 'b'", [`${"a".repeat(5_999)}😀tail`]);
  expect((await read(0))?.handbook).toBe(`${"a".repeat(5_999)}\n[cut: 6 more characters, pass from=5999]`);
  expect((await read(5_999))?.handbook).toBe("😀tail");
  // A complete short handbook that fits at the cap must stay complete, even when any cut marker would push it over.
  await w.q("update core.agents set handbook = 'short' where key = 'b'");
  const emptyMemory = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "" }));
  const fill = 14_000 - JSON.stringify(emptyMemory).length;
  const tight = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "m".repeat(fill) }));
  expect(JSON.stringify(tight).length).toBe(14_000);
  expect(tight?.handbook).toBe("short");
}, 30_000);

test("fleet_status {agent} carries the agent's live rules a page at a time", async () => {
  w = await world();
  await w.agent("b");
  const rules = `${"r".repeat(6_000)}${"s".repeat(6_000)}${"t".repeat(100)}`;
  await w.q("update core.agents set rules = $1 where key = 'b'", [rules]);
  const read = (rules_from: number) => w!.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "", rules_from }));
  const first = await read(0);
  expect(first?.rules).toBe(`${"r".repeat(6_000)}\n[cut: 6100 more characters, pass rules_from=6000]`);
  expect(first?.rules_chars).toBe(12_100);
  expect((await read(6_000))?.rules).toBe(`${"s".repeat(6_000)}\n[cut: 100 more characters, pass rules_from=12000]`);
  expect((await read(12_000))?.rules).toBe("t".repeat(100));
  // Many grants shorten both pages inside the reply cap; the rules page names the rules_from to read on from.
  const handbook = "h".repeat(7_000);
  await w.q("update core.agents set handbook = $1 where key = 'b'", [handbook]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, a.id, 'conn-' || g, 'tool-' || g from core.agents a cross join generate_series(1, 500) g where a.key = 'b'", [w.ws]);
  const shortened = await read(0);
  expect(JSON.stringify(shortened).length).toBeLessThanOrEqual(14_000);
  const [rulesText = "", rulesCut = ""] = shortened?.rules.split("\n[cut: ") ?? [];
  expect(rulesText.length).toBeLessThan(6_000);
  expect(rulesCut).toBe(`${rules.length - rulesText.length} more characters, pass rules_from=${rulesText.length}]`);
  const [handbookText = "", handbookCut = ""] = shortened?.handbook.split("\n[cut: ") ?? [];
  expect(handbookText.length).toBeLessThan(6_000);
  expect(handbookCut).toBe(`${handbook.length - handbookText.length} more characters, pass from=${handbookText.length}]`);
  const schema = z.object({ properties: z.record(z.string(), z.unknown()) }).parse(coreTools().find((one) => one.view.tool === "fleet_status")?.view?.parameters);
  expect(schema.properties.rules_from).toMatchObject({ type: "integer" });
}, 30_000);

test("the Steward's restored tools are the settler's alone: no other agent is offered them", () => {
  const tools = ["fleet_owner_cards", "coach_due", "coach_record", "owner_tasks_recheck"];
  const offered = (settler: boolean) => coreTools().filter((c) => !c.granted || (settler && c.settler)).map((c) => c.view.tool);
  for (const t of tools) expect([t, offered(true).includes(t), offered(false).includes(t)]).toEqual([t, true, false]);
});

// The recheck's close and cancel hints come from what the modules say of the linked items (linked:state) and the task's own times,
// computed from the code host's read: the kernel names no vendor.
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

test("a merge settles a recheck ask that names only the review, approval or merge; an ask that also names other work stays open", async () => {
  w = await world();
  const owner = async (title: string, pr: number) => {
    const t = await w!.tx((x) => createTask(x, { title, body: `PR: ${URL12.replace("12", String(pr))}`, assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
    await w!.q("update core.tasks set updated_at = now() - interval '3 days' where id = $1", [t]);
    return t;
  };
  const titles = ["Review and merge the retry fix", "Review and deploy the retry fix", "Merge and deploy the retry fix", "Review the retry fix", "Approve, merge, then announce it", "Merge the frontend and backend fix"];
  for (const [i, t] of titles.entries()) await owner(t, 100 + i);
  const got = await w.tx((x) => ownerRecheck(x.tx, x.ws, new Date()));
  expect(Object.fromEntries(got.tasks.map((t) => [t.title, t.finishes]))).toEqual({
    "Review and merge the retry fix": "merge",
    "Review and deploy the retry fix": "further",
    "Merge and deploy the retry fix": "further",
    "Review the retry fix": "review",
    "Approve, merge, then announce it": "further",
    "Merge the frontend and backend fix": "merge",
  });
  const merged = { url: URL12, state: "merged" as const, merged_at: "2026-11-21T09:00:00Z" };
  expect(hints({ finishes: "further" }, [fact(merged)]).tasks[0]).not.toHaveProperty("close");
  expect(hints({ finishes: "further" }, [fact({ state: "closed", closed_at: "2026-11-21T09:00:00Z" })]).tasks[0]).not.toHaveProperty("cancel");
  expect(hints({ finishes: "other" }, [fact(merged)]).tasks[0]?.close).toBe(`${URL12} merged 2026-11-21T09:00:00Z`);
}, 60_000);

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
  expect(r?.runs_more).toBe(false);
  expect(r?.traces_more).toBe(false);
  expect(r?.next_cursor).toBeUndefined();
  expect(r?.traces.slice(0, 2).map((x) => x.state)).toEqual(["done", "failed"]);
  expect(r?.traces[0]).toMatchObject({ last_words: ["Exported 12 rows."], steps: 1, usd: 0.5 });
  expect(r?.traces[1]).toMatchObject({ why: "the tool refused", failed_writes: ["sheets.append: refused"], last_words: ["Trying the export."], steps: 2, usd: 0.25 });
  expect(r?.traces[1]).not.toHaveProperty("truncated");
  expect(r?.traces[1]?.slowest_commands?.map((c) => c.replace(/ at \S+:/, ":"))).toEqual(["900.0s exit none: bun run ci-local", "300.0s exit 1: bun test core", "2.0s exit 0: git status"]);
  expect(r?.traces[0]).not.toHaveProperty("slowest_commands");
  expect(r?.spend.total_usd).toBe(0.75);
  expect(r?.spend.days[0]).toMatchObject({ calls: 2, usd: 0.75 });
  expect(r?.apps).toEqual([{ name: "dash", enabled: true, repo: "acme/dash", sources: ["github"] }]);
  // A full handbook page and a long memory fill the reply: the older runs give way first and a trace of the newest runs stays.
  await w.q("update core.agents set handbook = $1 where key = 'b'", ["h".repeat(7_000)]);
  const full = await read("m".repeat(7_000));
  expect(JSON.stringify(full).length).toBeLessThanOrEqual(14_000);
  expect(full?.traces.length).toBeGreaterThan(0);
  expect(full?.traces[0]).toMatchObject({ state: "done" });
  expect(full?.traces.find((trace) => trace.why === "the tool refused")?.truncated).toBe(true);
  // Fixed profile fields over the cap still keep the newest run and trace, say what was omitted, and page the rest without the profile.
  const newest = await quiet(w, b, "newest work");
  const newestNumber = await num(w, newest);
  await run(w, b, newest, { state: "failed", started: 1, ended: 1, why: "newest trace" });
  for (let i = 0; i < 13; i++) await run(w, b, t, { state: "failed", started: 40 + i, ended: 40 + i, why: `older ${i}` });
  await w.q("update core.agents set name = $1, handbook = $2 where key = 'b'", ["n".repeat(20_000), "h".repeat(20_000)]);
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) select $1, $2, 'conn-' || g, 'tool-' || g from generate_series(1, 500) g", [w.ws, b]);
  for (let i = 0; i < 15; i++) {
    await w.tx((x) => append(x.tx, x.ws, { source: "core", sourceId: `tail-${i}`, kind: "tool.tail_call", actor: { kind: "system" }, body: { agent: b, connection: `c${i}-${"x".repeat(90)}`, tool: `t${i}-${"y".repeat(90)}`, found: false }, at: new Date() }));
    await w.tx((x) => append(x.tx, x.ws, { source: "core", sourceId: `miss-${i}`, kind: "tool.find_miss", actor: { kind: "system" }, body: { agent: b, query: `q${i}-${"z".repeat(180)}` }, at: new Date() }));
  }
  await w.q(
    `update core.attempts
     set started_at = date_trunc('millisecond', now() - interval '2 hours') - split_part(why, ' ', 2)::int * interval '1 microsecond',
         ended_at = date_trunc('millisecond', now() - interval '2 hours') - split_part(why, ' ', 2)::int * interval '1 microsecond'
     where task_id = $1 and why like 'older %'`,
    [t],
  );
  const loadedRuns = Number((await w.q("select count(*)::int as n from (select id from core.attempts where agent_id = $1 order by started_at desc limit 20) x", [b]))[0].n);
  const loadedTraces = Number((await w.q("select count(*)::int as n from (select id from core.attempts where agent_id = $1 and ended_at is not null order by ended_at desc limit 4) x", [b]))[0].n);
  const review = await read("m".repeat(4_096));
  expect(JSON.stringify(review).length).toBeLessThanOrEqual(14_000);
  expect(review?.runs[0]).toMatchObject({ number: newestNumber, why: "newest trace" });
  expect(review?.traces[0]).toMatchObject({ task: newestNumber, why: "newest trace" });
  expect(review?.runs_more).toBe(true);
  expect(review?.traces_more).toBe(true);
  expect(review?.next_cursor).toEqual(expect.any(String));
  expect(review?.name).toContain("more characters]");
  expect(review?.handbook.startsWith("h")).toBe(true);
  expect(review?.memory).toHaveLength(4_096);
  expect(review?.tool_signals.tail_calls_more).toBeGreaterThan(0);
  expect(review?.tool_signals.find_misses_more).toBeGreaterThan(0);
  expect(review?.spend.days_more).toBeGreaterThan(0);
  expect(review?.grants_more).toBeGreaterThan(0);
  expect((review?.grants.length ?? 0) + (review?.grants_more ?? 0)).toBe(500);
  await run(w, b, newest, { state: "failed", started: 0, ended: 0, why: "after snapshot" });
  await w.q("update core.attempts set started_at = now() + interval '1 minute', ended_at = now() + interval '1 minute' where task_id = $1 and why = 'after snapshot'", [newest]);
  const seenRuns = new Set((review?.runs ?? []).map((one) => JSON.stringify(one)));
  const seenTraces = new Set((review?.traces ?? []).map((one) => JSON.stringify(one)));
  let cursor = review?.next_cursor;
  while (cursor) {
    const at = cursor;
    const page = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => { throw new Error("a cursor read must not load the profile"); }, cursor: at, now: new Date() }));
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(14_000);
    for (const field of ["description", "handbook", "skills", "grants", "spend", "apps", "memory", "tool_signals"]) expect(page).not.toHaveProperty(field);
    for (const one of page?.runs ?? []) seenRuns.add(JSON.stringify(one));
    for (const one of page?.traces ?? []) seenTraces.add(JSON.stringify(one));
    expect(page?.runs_more).toBe(seenRuns.size < loadedRuns);
    expect(page?.traces_more).toBe(seenTraces.size < loadedTraces);
    cursor = page?.next_cursor;
  }
  expect(seenRuns.size).toBe(loadedRuns);
  expect(seenTraces.size).toBe(loadedTraces);
  expect([...seenRuns].some((one) => one.includes("after snapshot"))).toBe(false);
});

test("fleet_status counts a Codex run's sandbox steps when it wrote no model outputs", async () => {
  w = await world();
  const b = await w.agent("b");
  const t = await quiet(w, b, "codex leak");
  await run(w, b, t, { state: "failed", started: 10, ended: 10, why: "wrote a tool call as text instead of making it" });
  const [attempt] = (await w.q("select id, work_item from core.attempts where task_id = $1 and started_at > now() - interval '1 hour'", [t])) as { id: string; work_item: string }[];
  for (const [i, steps] of [2, 3].entries()) {
    await w.q(
      "insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, state, spec, result) values ($1, $2, 'session', $3, $4, $5, $6, 'collected', '{}', $7)",
      [w.ws, `sbx-codex-${i}`, attempt!.work_item, attempt!.id, b, t, JSON.stringify({ exit: "done", steps })],
    );
  }
  const review = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "", now: new Date() }));
  expect(review?.traces[0]).toMatchObject({ why: "wrote a tool call as text instead of making it", steps: 5 });
});

test("the agent review cursor defers a trace before trimming detail that fits on its own page", async () => {
  w = await world();
  const b = await w.agent("b");
  const t = await quiet(w, b, "trace paging");
  await run(w, b, t, { state: "failed", started: 10, ended: 10, why: "newer trace" });
  await run(w, b, t, { state: "failed", started: 20, ended: 20, why: "older trace" });
  const attempts = (await w.q("select id, work_item from core.attempts where agent_id = $1 and task_id = $2 and started_at > now() - interval '1 hour' order by started_at desc", [b, t])) as { id: string; work_item: string }[];
  expect(attempts).toHaveLength(2);
  // Each trace carries about 8k of failed-write detail: either fits a cursor page alone, but not both together.
  for (const one of attempts) {
    for (let i = 0; i < 6; i++) {
      await w.q(
        "insert into core.writes (workspace_id, attempt_id, task_id, agent_id, connection, tool, state, args, digest, effect_key, authority) values ($1, $2, $3, $4, $5, $6, 'refused', '{}', 'd', $7, 'owner')",
        [w.ws, one.id, t, b, `conn-${"c".repeat(650)}`, `tool-${"t".repeat(650)}-${i}`, `k-${one.id}-${i}`],
      );
    }
    await w.q("insert into core.model_outputs (workspace_id, work_item, step, output) values ($1, $2, 'm1', $3)", [w.ws, one.work_item, JSON.stringify({ text: "last words survive" })]);
  }
  const cursor = Buffer.from(JSON.stringify({ runs: [], traces: attempts.map((one) => one.id) })).toString("base64url");
  const first = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "", cursor, now: new Date() }));
  expect(JSON.stringify(first).length).toBeLessThanOrEqual(14_000);
  expect(first?.traces).toHaveLength(1);
  expect(first?.traces[0]).toMatchObject({ why: "newer trace", last_words: ["last words survive"] });
  expect(first?.traces[0]?.failed_writes).toHaveLength(6);
  expect(first?.traces[0]).not.toHaveProperty("truncated");
  expect(first?.traces_more).toBe(true);
  expect(first?.next_cursor).toEqual(expect.any(String));
  const second = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "", cursor: first!.next_cursor!, now: new Date() }));
  expect(JSON.stringify(second).length).toBeLessThanOrEqual(14_000);
  expect(second?.traces).toHaveLength(1);
  expect(second?.traces[0]).toMatchObject({ why: "older trace", last_words: ["last words survive"] });
  expect(second?.traces[0]?.failed_writes).toHaveLength(6);
  expect(second?.traces[0]).not.toHaveProperty("truncated");
  expect(second?.traces_more).toBe(false);
  expect(second?.next_cursor).toBeUndefined();
  // A trace that does not fit even alone is trimmed to fit its page, and marked truncated.
  await run(w, b, t, { state: "failed", started: 30, ended: 30, why: "oversized trace" });
  const oversized = (await w.q("select id, work_item from core.attempts where agent_id = $1 and task_id = $2 and why = 'oversized trace'", [b, t]))[0] as { id: string; work_item: string };
  for (let i = 0; i < 6; i++) {
    await w.q(
      "insert into core.writes (workspace_id, attempt_id, task_id, agent_id, connection, tool, state, args, digest, effect_key, authority) values ($1, $2, $3, $4, $5, $6, 'failed', '{}', 'd', $7, 'owner')",
      [w.ws, oversized.id, t, b, `conn-${"c".repeat(2_000)}`, `tool-${"t".repeat(2_000)}-${i}`, `big-${i}`],
    );
  }
  await w.q("insert into core.model_outputs (workspace_id, work_item, step, output) values ($1, $2, 'm1', $3)", [w.ws, oversized.work_item, JSON.stringify({ text: "last words trimmed" })]);
  const bigCursor = Buffer.from(JSON.stringify({ runs: [], traces: [oversized.id] })).toString("base64url");
  const trimmed = await w.tx((x) => agentReview(x.tx, x.ws, "b", { memory: async () => "", cursor: bigCursor, now: new Date() }));
  expect(JSON.stringify(trimmed).length).toBeLessThanOrEqual(14_000);
  expect(trimmed?.traces).toHaveLength(1);
  expect(trimmed?.traces[0]).toMatchObject({ why: "oversized trace", failed_writes: [], last_words: [], truncated: true });
  expect(trimmed?.traces_more).toBe(false);
  expect(trimmed?.next_cursor).toBeUndefined();
}, 30_000);

test("fleet_status accepts the agent review cursor", () => {
  const status = coreTools().find((one) => one.view.tool === "fleet_status")?.view;
  const schema = z.object({ properties: z.record(z.string(), z.unknown()) }).parse(status?.parameters);
  expect(schema.properties).toHaveProperty("cursor");
  expect(schema.properties.cursor).toMatchObject({ type: "string" });
  expect(isAgentReviewCursor("zzzzzzzzzzzz~-~0~-~0")).toBe(false);
  expect(isAgentReviewCursor("0~0.A~1~-~0")).toBe(false);
  expect(isAgentReviewCursor("e30")).toBe(false);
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

test("fleet_due counts dead events and waiting asks a finished check has seen only when one is newer, and once a day", async () => {
  w = await world();
  const x = w;
  const due = async () => (await x.tx((y) => fleetDue(y.tx, y.ws, new Date()))).lists.filter((l) => l === "dead_events" || l === "asked").sort();
  const dead = (subject: string) => x.q("insert into core.dispositions (workspace_id, subject_kind, subject, position, outcome, why, at) values ($1, 'subscription', $2, 42, 'poison', 'boom', now() - interval '3 hours')", [x.ws, subject]);
  const a = await x.agent("a");
  // An ask joins the list an hour after its task last moved: `minutes` ago is past that hour.
  const ask = async (minutes: number) => {
    const t = await quiet(x, a, "an ask");
    await x.q(`update core.tasks set status = 'waiting_owner', waiting_on = '{"kind": "reply", "requester": {"kind": "agent"}}', updated_at = now() - make_interval(mins => $2) where id = $1`, [t, 60 + minutes]);
  };
  await dead("subscription:s1");
  await ask(180);
  expect(await due()).toEqual(["asked", "dead_events"]);
  const check = await quiet(x, a, "check");
  const only = { tool: "core.fleet_due", nonempty: ["lists"] };
  const [s] = await x.q("insert into core.schedules (workspace_id, agent_id, task_template, next_at) values ($1, $2, $3, now() + interval '1 year') returning id", [x.ws, a, JSON.stringify({ title: "check", only_if: only })]);
  await x.q("update core.tasks set schedule_id = $2 where id = $1", [check, s?.id]);
  // A check that failed saw nothing.
  await run(x, a, check, { state: "failed", started: 90 });
  expect(await due()).toEqual(["asked", "dead_events"]);
  await run(x, a, check, { state: "done", started: 60 });
  expect(await due()).toEqual([]);
  await x.q("update core.dispositions set at = now() - interval '30 minutes'");
  await ask(30);
  expect(await due()).toEqual(["asked", "dead_events"]);
  await run(x, a, check, { state: "done", started: 10 });
  expect(await due()).toEqual([]);
  await x.q("update core.attempts set started_at = started_at - interval '1 day' where task_id = $1", [check]);
  expect(await due()).toEqual(["asked", "dead_events"]);
}, 30_000);
