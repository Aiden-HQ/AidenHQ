import { expect, test } from "bun:test";
import { SandboxId, TaskId } from "../../src/kinds/index.ts";
import { OPENROUTER_PICKS } from "../../src/models/index.ts";
import { AgentPage, boardRoutes, isRaw } from "../../src/board/index.ts";
import { sandboxCaller } from "../../src/sandbox/index.ts";
import { assign, comment, createTask, resumeWait } from "../../src/work/index.ts";
import { channelChat } from "../chat-fixture.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { raiseNoComputers } from "../../src/loop/index.ts";
import { FLOW_TABLES } from "../flow-tables.ts";
import { resetChecks, sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import type { Executor, ToolResult } from "../../src/writes/index.ts";
import type { TaskWaits } from "../../src/loop/index.ts";

// An agent's run (a Codex turn in its computer, ADR 0024) as the work a run does: its tools through the kernel's MCP, what it
// posts, who it tells, and what the task's own settings decide. Each box is scripted (loop-world.ts): its calls are made through
// the agent's real tools, grants and gates, and its words are the run's final.

// A world is shared: a test names its own agents and tasks, and what it sets (the vendor's answers, the modules' waits) is read by the
// world's ports at call time and put back before the next test.
const ctx: { reads?: (c: { connection: string; tool: string; args: unknown }) => ToolResult; executor?: Executor; waits?: TaskWaits } = {};
const logs: string[] = [];
const reset = async (l: LoopWorld, _kind?: unknown) => {
  delete ctx.reads;
  delete ctx.executor;
  delete ctx.waits;
  logs.length = 0;
  l.clock.offsetMs = 0;
  await resetChecks(l);
};
const tables = () => FLOW_TABLES;
// The file's worlds, one open at a time (tests are grouped by it): the common one, boxes the test ends itself on a stub launcher,
// and the ones a different boot needs (one attempt per run; the first agent run of a kernel; a kernel with no agent computers).
type Kind = "plain" | "manual" | "engineer" | "first" | "bare";
const make = (kind: Kind) => {
  if (kind === "manual") return loopWorld({ manualBoxes: true, pauseMs: 100, logs });
  if (kind === "engineer") return loopWorld({ attempts: 1, reads: () => ({ kind: "ok", result: "fine" }) });
  if (kind === "first") return loopWorld();
  if (kind === "bare") return loopWorld({ noComputers: true });
  return loopWorld({ reads: (c) => (ctx.reads ? ctx.reads(c) : { kind: "ok", result: `read ${c.connection}.${c.tool}` }), executor: { execute: async (c) => (ctx.executor ? ctx.executor.execute(c) : { outcome: "delivered", result: "ok" }) }, waits: async (task) => (ctx.waits ? ctx.waits(task) : false), logs });
};
const fresh = sharedWorld(make, reset, { key: (kind: Kind) => kind, tables });
const shared = () => fresh("plain");
const manualWorld = () => fresh("manual");
const engineer = () => fresh("engineer");
const firstRun = () => fresh("first");
const bare = () => fresh("bare");

const spend = async (l: LoopWorld) => (await l.q("select status from core.spend where workspace_id = $1 order by at", [l.ws])).map((r) => String(r.status));
const childOf = async (l: LoopWorld, parent: TaskId) => TaskId.parse((await l.q("select id from core.tasks where parent_id = $1", [parent]))[0]?.id);
const grant = (l: LoopWorld, agent: string, ...tools: string[]) =>
  l.q(`insert into core.grants (workspace_id, agent_id, connection, tool) values ${tools.map((_, i) => `($1, $2, 'core', $${i + 3})`).join(", ")}`, [l.ws, agent, ...tools]);

// The newest agent box of a task, once its attempt waits on it.
// The engine sleeps a pause out on the database's clock and looks again at its backstop: `afterPause` hints it on each poll instead.
async function box(l: LoopWorld, task: TaskId, n: number, afterPause = false) {
  await until(`box ${n} waits`, async () => {
    if (afterPause) await l.q("select pg_notify('core_wake', '')");
    const rows = await l.q("select s.id from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]);
    return rows.length >= 1 && (await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [task]))[0]?.n === n;
  });
  const r = (await l.q("select id, wait, gen from core.sandboxes where task_id = $1 order by created_at desc limit 1", [task]))[0];
  return { id: SandboxId.parse(r?.id), wait: String(r?.wait), gen: Number(r?.gen) };
}
// The box ends as the runner reports it; a run that says nothing of its calls made one.
async function ends(l: LoopWorld, b: { id: string; wait: string }, result: Record<string, unknown>, runState: Record<string, unknown> = { calls: 1 }) {
  await l.tx(async (t) => {
    await t.tx.query("update core.sandboxes set state = 'exited', result = $2, run_state = $3, ended_at = now() where id = $1", [b.id, JSON.stringify(result), JSON.stringify(runState)]);
    await resumeWait(t, b.wait, { exited: true });
  });
}

test("wake → run → reply", async () => {
  const w = await shared();
  const agent = await w.agent("researcher");
  await w.tool(agent, "slack", "read");
  w.replyAs(agent, { events: calls(fnCall("c1", "slack__read", '{"q":"x"}')) }, { events: answer("Here is what I found.") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(w.calls(agent).map((c) => [c.name, c.isError])).toEqual([["slack__read", false]]);
  expect(w.calls(agent)[0]?.text).toContain("read slack.read");
  const said = await w.comments(task);
  expect(said.map((c) => c.body)).toEqual(["Here is what I found."]);
  expect(said[0]?.author.kind).toBe("agent");
  expect((await spend(w)).every((s) => s === "settled")).toBe(true);
});

test("a granted settings tool goes from a run's call to a committed revision", async () => {
  const w = await shared();
  const agent = await w.agent("aiden");
  // The core tools' rows are the runtime's (installed at start); the grant is the test's.
  await grant(w, agent, "change_settings");
  w.replyAs(agent, { events: calls(fnCall("c1", "core__change_settings", JSON.stringify({ changes: [{ subject: { kind: "setting", key: "summon" }, value: "off", base: 0 }] }))) }, { events: answer("Done.") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(w.calls(agent)[0]?.text).not.toContain("unknown_tool");
  expect((await w.q("select value from core.settings where key = 'summon'"))[0]?.value).toBe("off");
  expect((await w.q("select via, by->>'kind' as by from core.revisions"))[0]).toEqual({ via: "agent", by: "agent" });
});

test("a call missing an argument its tool needs is refused by the tool's schema, and the run goes on", async () => {
  const w = await shared();
  const agent = await w.agent("a");
  await grant(w, agent, "task_comment");
  w.replyAs(agent, { events: calls(fnCall("c1", "core__task_comment", "{}")) }, { events: calls(fnCall("c2", "core__task_comment", '{"body":"now with words"}')) }, { events: answer("done") });
  const task = await w.task(agent);
  await w.settled(task);
  const made = w.calls(agent);
  expect(made[0]?.isError).toBe(true);
  expect(made[0]?.text).toMatch(/^error: schema: .*body/s);
  expect(made[1]?.isError).toBe(false);
  expect((await w.comments(task)).map((c) => c.body)).toEqual(["now with words", "done"]);
});

test("a final promising a follow-up is not sent back when a module holds a wait for the task", async () => {
  const asked: string[] = [];
  const w = await shared();
  ctx.waits = async (task) => (asked.push(task), true);
  const agent = await w.agent("a");
  w.replyAs(agent, { events: calls(fnCall("r1", "core__task_get", "{}")) }, { events: answer("Merged, not live yet: I'll check again once it deploys.") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(asked).toEqual([task]);
  expect(await w.specs(agent)).toHaveLength(1);
  expect((await w.comments(task)).map((c) => c.body)).toEqual(["Merged, not live yet: I'll check again once it deploys."]);
});

test("a run that closes its task with a note and ends with a reply posts the reply once", async () => {
  const w = await shared();
  const agent = await w.agent("a");
  await grant(w, agent, "task_close");
  w.replyAs(agent, { events: calls(fnCall("x1", "core__task_close", '{"status":"done","note":"Check-in: nothing to catch up."}')) }, { events: answer("Check-in done: nothing to catch up.") });
  const t = await w.task(agent, { title: "check in" });
  await w.settled(t);
  expect((await w.comments(t)).filter((c) => c.author.kind === "agent").map((c) => c.body)).toEqual(["Check-in done: nothing to catch up."]);
  // With no reply, the note is the record.
  w.replyAs(agent, { events: calls(fnCall("x2", "core__task_close", '{"status":"done","note":"Nothing to catch up."}')) }, { events: answer("NO_REPLY") });
  const quiet = await w.task(agent, { title: "check in again" });
  await w.settled(quiet);
  expect((await w.comments(quiet)).filter((c) => c.author.kind === "agent").map((c) => c.body)).toEqual(["Nothing to catch up."]);
});

test("a scheduled run that changed nothing closes on a note that lists what it read; one that changed something keeps its note", async () => {
  const w = await shared();
  ctx.reads = () => ({ kind: "ok", result: "nothing new" });
  const x = w;
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  await grant(w, agent, "task_close", "memory_note");
  await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{}', '0 * * * *', 'UTC', now() + interval '1 year')", [w.ws, agent]);
  const schedule = String((await w.q("select id from core.schedules where workspace_id = $1", [w.ws]))[0]?.id);
  const by = { kind: "schedule" as const, schedule };
  const close = (id: string) => fnCall(id, "core__task_close", '{"status":"done","note":"Nothing to catch up."}');
  const said = async (t: TaskId) => (await x.comments(t)).filter((c) => c.author.kind === "agent").map((c) => c.body);

  w.replyAs(agent, { events: calls(fnCall("r1", "slack__read", '{"channel":"C1","mine":true,"limit":5}'), fnCall("r2", "slack__read", '{"channel":"C1","mine":true}')) }, { events: calls(close("c1")) }, { events: answer("NO_REPLY") });
  const quiet = await w.task(agent, { title: "check in", by });
  await w.settled(quiet);
  expect(await said(quiet)).toEqual(["Nothing to catch up.\n\nChecked: slack.read (mine)."]);

  // A note it saved is a change: the close note stays as the agent wrote it.
  w.replyAs(agent, { events: calls(fnCall("r3", "slack__read", "{}"), fnCall("n1", "core__memory_note", '{"fact":"The check-in found nothing.","src":"https://example.test/run","ends":"never"}')) }, { events: calls(close("c2")) }, { events: answer("NO_REPLY") });
  const moved = await w.task(agent, { title: "check in again", by });
  await w.settled(moved);
  expect(await said(moved)).toEqual(["Nothing to catch up."]);

  // Its final words, when it says them, are the record that carries the reads.
  w.replyAs(agent, { events: calls(fnCall("r5", "slack__read", "{}")) }, { events: calls(close("c4")) }, { events: answer("Checked in: nothing moved.") });
  const worded = await w.task(agent, { title: "check in, worded", by });
  await w.settled(worded);
  expect(await said(worded)).toEqual(["Checked in: nothing moved.\n\nChecked: slack.read."]);

  // A silent end's note is the record, and carries them too.
  w.replyAs(agent, { events: calls(fnCall("r6", "slack__read", "{}")) }, { events: calls(close("c5")) }, { events: answer("Nothing moved.\nNO_REPLY") });
  const silent = await w.task(agent, { title: "check in, silent", by });
  await w.settled(silent);
  expect(await said(silent)).toEqual(["Nothing moved.\n\nChecked: slack.read."]);

  // A task no schedule filed keeps its note as written.
  w.replyAs(agent, { events: calls(fnCall("r4", "slack__read", "{}")) }, { events: calls(close("c3")) }, { events: answer("NO_REPLY") });
  const plain = await w.task(agent, { title: "plain" });
  await w.settled(plain);
  expect(await said(plain)).toEqual(["Nothing to catch up."]);
});

test("NO_REPLY posts nothing", async () => {
  const w = await shared();
  const agent = await w.agent("a");
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const task = await w.task(agent);
  await w.settled(task);
  expect(await w.comments(task)).toEqual([]);
  expect((await w.attempts(task))[0]?.state).toBe("done");
});

test("words ending in a NO_REPLY line are the run's note: posted on the task in place of the close note, relayed to no one", async () => {
  const w = await shared();
  const agent = await w.agent("a");
  await grant(w, agent, "task_close");
  w.replyAs(agent, { events: calls(fnCall("x1", "core__task_close", '{"status":"done","note":"Closed."}')) }, { events: answer("Checked the PR: merged.\nNO_REPLY") });
  const t = await w.task(agent, { title: "check" });
  await w.settled(t);
  expect((await w.comments(t)).filter((c) => c.author.kind === "agent").map((c) => [c.kind, c.body])).toEqual([["notice", "Checked the PR: merged."]]);
});

test("refused calls are answered and never fail the run", async () => {
  let ran = 0;
  const w = await shared();
  ctx.reads = () => (ran++, { kind: "ok", result: "x" });
  const agent = await w.agent("a");
  await w.tool(agent, "slack", "read");
  const bad = (id: string) => ({ events: calls(fnCall(id, "slack__read", '{"q":5}')) });
  w.replyAs(agent, bad("r1"), bad("r2"), bad("r3"), bad("r4"), { events: calls(fnCall("r5", "slack__read", '{"q":"x"}')) }, { events: answer("ok") });
  const t = await w.task(agent, { title: "refused" });
  await w.settled(t);
  expect(ran).toBe(1);
  expect(w.calls(agent).map((c) => c.isError)).toEqual([true, true, true, true, false]);
  expect((await w.attempts(t))[0]?.state).toBe("done");
});

test("a tool the agent isn't granted is refused, not run", async () => {
  let ran = 0;
  const w = await shared();
  ctx.reads = () => (ran++, { kind: "ok", result: "x" });
  const agent = await w.agent("a");
  await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'slack', 'secret', 'read')", [w.ws]);
  w.replyAs(agent, { events: calls(fnCall("c1", "slack__secret", "{}")) }, { events: answer("ok") });
  await w.settled(await w.task(agent));
  expect(ran).toBe(0);
  expect(w.calls(agent)[0]?.text).toStartWith("error: unknown_tool");
});

test("child done reaches the requester", async () => {
  const w = await shared();
  const aiden = await w.agent("aiden");
  const b = await w.agent("b");
  w.replyAs(aiden, { events: calls(fnCall("c1", "core__task_create", JSON.stringify({ title: "look it up", body: "Find the answer.", assignee: { agent: "b" } }))) }, { events: answer("Filed it.") }, { events: answer("B says 42.") });
  w.replyAs(b, { events: calls(fnCall("b1", "core__task_get", "{}")) }, { events: answer("The answer is 42.") });
  const mine = await w.task(aiden, { title: "standing" });
  await w.settled(mine);
  const child = await childOf(w, mine);
  await w.settled(child);
  await w.settled(mine, 2);
  const dones = await w.q("select body from core.inputs where task_id = $1 and body->>'kind' = 'child.done'", [mine]);
  expect(dones.length).toBe(1);
  expect((await w.comments(mine)).map((c) => c.body)).toContain("B says 42.");
});

test("a destructive write is reviewed by the reviewer before it is sent", async () => {
  let vendor = 0;
  const w = await shared();
  ctx.executor = { execute: async () => (vendor++, { outcome: "delivered", result: "gone" }) };
  const agent = await w.agent("a");
  await w.tool(agent, "mail", "drop", { access: "destructive" });
  const verdict = JSON.stringify({ decision: "approve", reason_code: "clean", reason: "the owner asked for it", findings: [] });
  w.replyAs(agent, { events: calls(fnCall("c1", "mail__drop", '{"q":"old"}')) }, { events: answer(verdict) }, { events: answer("Dropped the old mail.") });
  const task = await w.task(agent, { title: "drop the old mail" });
  await w.settled(task);
  await until("the write is sent", async () => vendor === 1 || undefined);
  expect(vendor).toBe(1);
  expect((await w.q("select status from core.spend where step like 'review:%'")).map((r) => r.status)).toEqual(["settled"]);
  expect(w.bodies(agent)[0]?.["model"]).toBe(OPENROUTER_PICKS.checker.model);
  expect((await w.comments(task)).map((c) => c.body)).toEqual(["Dropped the old mail."]);
});

test("a model the owner set on a task wins over its agent's pick on the provider it was picked for, and is ignored on another", async () => {
  const w = await shared();
  const x = w;
  const agent = await w.agent("a");
  const run = async (title: string, executor: object) => {
    x.replyAs(agent, { events: answer("Done.") });
    // The task and its model in one transaction: no run starts between them.
    return x.tx(async (t) => {
      const task = await createTask(t, { title, body: "Do the work.", assignee: { agent }, by: x.owner, authority: "owner" });
      await t.tx.query("update core.tasks set executor = $2 where id = $1", [task, JSON.stringify(executor)]);
      return task;
    });
  };
  const mine = await run("mine", { model: OPENROUTER_PICKS.checker.model, effort: "low", provider: "openrouter" });
  await w.settled(mine);
  const own = (await w.specs(agent)).at(-1);
  expect(own?.model).toBe(OPENROUTER_PICKS.checker.model);
  expect(own?.effort).toBe("low");
  const other = await run("other", { model: OPENROUTER_PICKS.checker.model, provider: "claude" });
  await w.settled(other);
  expect((await w.specs(agent)).at(-1)?.model).toBe(OPENROUTER_PICKS.default.model);
});

// A box's launch (`sandbox.requested`) is not something the run did: a routine run that found nothing stays out of Activity.
test("a routine run that found nothing is left out of the agent's Activity; a run that did anything, or a plain task, shows", async () => {
  const w = await shared();
  const x = w;
  const agent = await w.agent("scout");
  await w.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at) values ($1, $2, '{}', '0 * * * *', 'UTC', now() + interval '1 year')", [w.ws, agent]);
  const schedule = String((await w.q("select id from core.schedules where workspace_id = $1", [w.ws]))[0]?.id);
  const finish = calls(fnCall("f", "core__task_close", '{"status":"done"}'));
  const run = async (title: string, routine: boolean, first = finish) => {
    x.replyAs(agent, { events: first }, { events: answer("NO_REPLY") });
    const t = await x.task(agent, { title, ...(routine ? { by: { kind: "schedule" as const, schedule } } : {}) });
    await x.settled(t);
    if (routine) await x.q("update core.tasks set schedule_id = $2 where id = $1", [t, schedule]);
  };
  await run("quiet", true);
  await run("told the owner", true, calls(fnCall("n", "core__notify", '{"kind":"alert","text":"Prod is down."}'), fnCall("f", "core__task_close", '{"status":"done"}')));
  await run("not a routine", false);
  const route = boardRoutes({ store: x.core.store, settings: x.core.settings, writes: x.core.writes, work: { engine: x.core.engine, now: () => new Date(), attests: () => false } }).find((r) => !isRaw(r) && r.method === "GET" && r.path === "/api/agents/:key");
  if (!route || isRaw(route)) throw new Error("no agent page route");
  const page = AgentPage.parse(JSON.parse(JSON.stringify(await route.handle({ ws: x.ws, user: x.ownerId, via: "board", input: {}, params: { key: "scout" }, req: new Request("http://board.test/") }))));
  const shown = [...new Set(page.runs.map((r) => r.task.title))].sort();
  expect(shown).toEqual(["not a routine", "told the owner"]);
  expect(page.runs.every((r) => r.state === "done" && r.durationMs !== null && r.usd >= 0)).toBe(true);
});

test("a plan-limit pause rides the attempt's own wait record, so the chat says why it waits", async () => {
  // The provider names its reset a second away: the test watches the attempt's wait record while the run sleeps, then lets it resume.
  const l = await manualWorld();
  const agent = await l.agent("a");
  const task = await l.task(agent, { title: "one" });
  const first = await box(l, task, 1);
  await ends(l, first, { exit: "harness_failed", final: "", why: "model calls are paused", harnessSession: "thread-q" }, { paused: { kind: "quota", message: "Insufficient credits", resetAt: new Date(Date.now() + 1_000).toISOString() }, worked: true, created: 0 });
  const waiting = await until("the attempt sleeps off the plan limit", async () => {
    const rows = (await l.q("select waiting from core.attempts where task_id = $1 and state = 'running'", [task])) as { waiting: { pause?: { state: string; message: string } } | null }[];
    return rows.find((r) => r.waiting?.pause)?.waiting;
  });
  // The same record the board reads: the kind, and the provider's words (never "is working" without a reason).
  expect(waiting?.pause?.state).toBe("quota");
  expect(waiting?.pause?.message).toContain("Insufficient credits");
  const second = await box(l, task, 2, true);
  await ends(l, second, { exit: "done", final: "back", harnessSession: "thread-q" });
  await l.settled(task);
  expect((await l.comments(task)).map((c) => c.body)).toEqual(["back"]);
  // The record is cleared on resume.
  expect(((await l.q("select waiting from core.attempts where task_id = $1", [task])) as { waiting: unknown }[])[0]?.waiting).toBeNull();
}, 30_000);

// A plan limit tells the owner once an hour per kind (a `notice.owner` keyed `quota:<kind>:<hour>`), and the run waits it out.
test("a plan limit tells the owner once an hour, however many runs it pauses", async () => {
  const l = await manualWorld();
  const agent = await l.agent("a");
  const pause = { paused: { kind: "quota", message: "Insufficient credits" }, worked: true, created: 0 };
  const task = await l.task(agent, { title: "one" });
  await ends(l, await box(l, task, 1), { exit: "harness_failed", final: "", why: "paused", harnessSession: "t" }, pause);
  await ends(l, await box(l, task, 2, true), { exit: "done", final: "back", harnessSession: "t" });
  await l.settled(task);
  expect((await l.events("notice.owner")).length).toBe(1);
  const two = await l.task(agent, { title: "two" });
  await ends(l, await box(l, two, 1), { exit: "harness_failed", final: "", why: "paused", harnessSession: "t" }, pause);
  await ends(l, await box(l, two, 2, true), { exit: "done", final: "again", harnessSession: "t" });
  await l.settled(two);
  expect((await l.events("notice.owner")).length).toBe(1);
});

// A refused key or sign-in ends the run with a lasting reply that names Settings > Model and provider (never the provider's
// words), one log line and one hourly owner notice, and never waits.
test("a key the provider rejects ends the run with a lasting reply, one log line and one notice, and never waits", async () => {
  const l = await manualWorld();
  const agent = await l.agent("a");
  const task = await l.task(agent, { title: "one" });
  await ends(l, await box(l, task, 1), { exit: "harness_failed", final: "", why: "paused", harnessSession: "t" }, { paused: { kind: "auth", message: "User not found." }, worked: true, created: 0 });
  await l.settled(task);
  const said = (await l.comments(task)).map((c) => c.body);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("Settings > Model and provider");
  expect(said[0]).not.toContain("User not found");
  expect((await l.q("select count(*)::int as n from core.sandboxes where task_id = $1", [task]))[0]?.n).toBe(1);
  expect(logs.filter((x) => x.startsWith("codex: a model call was refused for its key or sign-in")).length).toBe(1);
  expect((await l.events("notice.owner")).length).toBe(1);
});

test("superseded attempt publishes nothing", async () => {
  const l = await manualWorld();
  const aiden = await l.agent("aiden");
  const b = await l.agent("b");
  const other = await l.agent("other");
  const mine = await l.task(aiden);
  const parent = await box(l, mine, 1);
  // Aiden's run files the child through its box's MCP, then ends.
  const caller = await l.core.store.tx((tx) => sandboxCaller(tx, { id: parent.id, gen: parent.gen }));
  if (!caller?.ref || !l.core.agentCalls) throw new Error("the box has no live attempt");
  const filed = await l.core.agentCalls.call({ ...caller, ref: caller.ref }, "core__task_create", { title: "slow", body: "Take your time.", assignee: { agent: "b" } });
  expect(filed.isError).toBe(false);
  await ends(l, parent, { exit: "done", final: "Filed.", harnessSession: "thread-a" });
  await l.settled(mine);
  const child = await childOf(l, mine);
  // B's run is under way when the owner reassigns the child.
  const slow = await box(l, child, 1);
  await l.tx((x) => assign(x, child, { to: { agent: other }, by: l.owner, authority: "owner" }));
  // B's late answer still arrives; only then does it matter that nothing was published.
  await ends(l, slow, { exit: "done", final: "late answer", harnessSession: "thread-b" });
  await until("B's attempt ends", async () => (await l.q("select state from core.attempts where task_id = $1 and agent_id = $2", [child, b]))?.[0]?.state !== "running" || undefined);
  await until("the engine has nothing left to run", async () => (await l.q("select 1 from absurd.t_runs where state in ('pending', 'running') limit 1")).length === 0 || undefined);
  expect((await l.q("select body from core.comments where task_id = $1 and author->>'agent' = $2", [child, b])).length).toBe(0);
  expect((await l.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.done' and sender->>'agent' = $2", [mine, b])).length).toBe(0);
});

test("an engineer run that only posted status messages and ended on a plan line is sent back, then stops with a notice", async () => {
  const w = await engineer();
  const eng = await w.agent("engineer");
  await w.tool(eng, "code", "code_session");
  await grant(w, eng, "task_comment", "task_get");
  // (a) a status comment, then only plan lines: sent back five times, then "Stopped before finishing" instead of the plan line.
  w.replyAs(eng, { events: calls(fnCall("c1", "core__task_comment", '{"body":"On it."}'), fnCall("c2", "core__task_get", "{}")) }, ...Array.from({ length: 6 }, () => ({ events: answer("Now I'll add the backoff.") })));
  const a = await w.task(eng, { title: "a" });
  await w.settled(a);
  const said = (await w.comments(a)).map((c) => c.body);
  expect(said).toHaveLength(2);
  expect(said[1]).toStartWith("**Stopped before finishing:**");
  expect(said.join("\n")).not.toContain("Now I'll add the backoff.");
  expect(await w.specs(eng)).toHaveLength(6);

  // (b) any other tool call is work: a report built from another connection's read is the reply, not retried.
  await w.tool(eng, "github", "pr_read");
  const before = (await w.specs(eng)).length;
  w.replyAs(eng, { events: calls(fnCall("g1", "github__pr_read", '{"n":1}')) }, { events: answer("PR 1 is green.") });
  const b = await w.task(eng, { title: "b" });
  await w.settled(b);
  expect((await w.comments(b)).map((c) => c.body)).toEqual(["PR 1 is green."]);
  expect((await w.specs(eng)).length - before).toBe(1);

  // (c) a closing call ends a run on purpose, and an agent with no coding tool answers in words as before.
  await grant(w, eng, "task_close");
  const closing = (await w.specs(eng)).length;
  w.replyAs(eng, { events: calls(fnCall("x1", "core__task_close", '{"status":"done"}')) }, { events: answer("Nothing needed building.") });
  const done = await w.task(eng, { title: "closing" });
  await w.settled(done);
  expect((await w.comments(done)).map((x) => x.body)).toEqual(["Nothing needed building."]);
  expect((await w.specs(eng)).length - closing).toBe(1);
  const plain = await w.agent("analyst");
  await grant(w, plain, "task_comment");
  w.replyAs(plain, { events: calls(fnCall("k1", "core__task_comment", '{"body":"Waiting."}')) }, { events: answer("Nothing to build here.") });
  const c = await w.task(plain, { title: "c" });
  await w.settled(c);
  expect((await w.comments(c)).map((x) => x.body).at(-1)).toBe("Nothing to build here.");
  expect(await w.specs(plain)).toHaveLength(1);
});

test("the first agent run of a kernel with computers closes the owner's task about them", async () => {
  const w = await firstRun();
  await w.tx((x) => raiseNoComputers(x));
  const agent = await w.agent("worker");
  w.replyAs(agent, { events: answer("Done.") });
  const task = await w.task(agent, { title: "do it" });
  await w.settled(task);
  expect(await w.q("select t.status from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = 'core:no-computers'")).toEqual([{ status: "done" }]);
});

test("a kernel with no agent computers holds each run with its work owed, and tells the owner once in Needs you", async () => {
  const w = await bare();
  const agent = await w.agent("worker");
  const tasks = [await w.task(agent, { title: "do it" }), await w.task(agent, { title: "and this" })];
  for (const task of tasks) await until("the run waits", async () => (await w?.q("select 1 from core.attempts where task_id = $1 and state = 'running' and waiting->>'kind' = 'timer'", [task]))?.length || undefined);
  // The work is still owed: nothing was acked, and nothing failed.
  for (const task of tasks) expect((await w.q("select fails, acked < revision as owed from core.pending where task_id = $1", [task]))[0]).toEqual({ fails: 0, owed: true });
  const told = await w.q("select t.title, t.status, t.labels, t.assignee_user_id from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = 'core:no-computers'");
  expect(told).toEqual([{ title: "Agent runs need agent computers", status: "open", labels: ["needs-response"], assignee_user_id: w.ownerId }]);
  // A chat says why its answer waits.
  const chat = await w.task(agent, { title: "chat" });
  await channelChat(w.q, agent, chat);
  const by = w.owner;
  await w.tx((x) => comment(x, chat, { body: "hello?", by }));
  await until("the chat says why", async () => (await w?.q("select 1 from core.comments where task_id = $1 and kind = 'notice' and body like '%no agent computers%'", [chat]))?.length || undefined);
});
