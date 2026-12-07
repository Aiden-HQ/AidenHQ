import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { AgentId, AttemptId, TaskId, UserId } from "../../src/kinds/index.ts";
import { applyTask, assign, close, comment, createTask, taskStep, waitOn, type TaskState } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";

// The legacy dispatcher's two rules the core had lost: a task handed to its agent with no request is greeted instead of run, and
// only the owner's, the asker's or a fleet overseer's comments start work.
const A = AgentId.parse(randomUUID());
const B = AgentId.parse(randomUUID());
const open: TaskState = { status: "open", assignee: { agent: A }, waiting: null, run: null };
const T = TaskId.parse(randomUUID());
const ownerUser = { kind: "user" as const, user: UserId.parse(randomUUID()) };
const external = { kind: "connector" as const, connection: "slack", externalId: "U1", attestedOwner: false };
const from = (agent: AgentId) => ({ kind: "agent" as const, agent, attempt: AttemptId.parse("run") });
const say = (agent: AgentId, starts?: boolean) => ({ kind: "comment" as const, from: from(agent), authority: "owner" as const, ownerPrincipal: false, body: "hi", ...(starts === undefined ? {} : { starts }) });

describe("who starts work (reducer)", () => {
  test("a comment from an agent that may not start work enqueues nothing and redirects its writer", () => {
    expect(taskStep(open, say(B, false)).effects).toEqual([{ kind: "redirect", agent: B }]);
    expect(taskStep(open, say(B, true)).effects.map((e) => e.kind)).toEqual(["enqueue"]);
    expect(taskStep(open, say(B)).effects.map((e) => e.kind)).toEqual(["enqueue"]);
  });
  test("the assignee's own words stay its output, and a closed task is not reopened by an agent that starts nothing", () => {
    expect(taskStep(open, say(A, false)).effects).toEqual([]);
    expect(taskStep({ ...open, status: "done" }, say(B, false)).effects).toEqual([]);
    expect(taskStep({ ...open, status: "done" }, say(B, true)).effects.map((e) => e.kind)).toContain("enqueue");
  });
  test("the assignee's words from a routine's run (its check-in) are new input there", () => {
    expect(taskStep(open, { ...say(A), fromRoutine: true }).effects.map((e) => e.kind)).toEqual(["enqueue"]);
  });
  test("only the owner's own words wake an owner task's filer: an agent's comment inheriting owner authority does not", () => {
    const held: TaskState = { status: "open", assignee: { user: UserId.parse(randomUUID()) }, waiting: null, run: null, filer: { kind: "agent", agent: A } };
    const byOwner = { kind: "comment" as const, from: ownerUser, authority: "owner" as const, ownerPrincipal: true, body: "Reboot at 02:00" };
    expect(taskStep(held, byOwner).effects).toEqual([{ kind: "filer_part", agent: A, input: { sender: ownerUser, authority: "owner", body: { kind: "comment", body: "Reboot at 02:00" } } }]);
    expect(taskStep(held, { ...byOwner, from: from(A), ownerPrincipal: false }).effects).toEqual([]);
    expect(taskStep(held, { ...byOwner, from: external, ownerPrincipal: false }).effects).toEqual([]);
    // A module filer gets an event, not a part; a task with no filer wakes nothing.
    expect(taskStep({ ...held, filer: { kind: "module", module: "security" } }, byOwner).effects).toEqual([{ kind: "owner_replied", module: "security" }]);
    const { filer: _none, ...unfiled } = held;
    expect(taskStep(unfiled, byOwner).effects).toEqual([]);
    // A task waiting on the owner's answer keeps its reply branch, and a filer gets no part from it.
    const waiting: TaskState = { ...held, status: "waiting_owner", waiting: { kind: "reply", run: "r1", wait: "o:reply:q", requester: { kind: "owner" } } };
    expect(taskStep(waiting, byOwner).effects.map((e) => e.kind)).toEqual(["signal", "event"]);
    // A task waiting on an agent's reply is that agent's to answer, so the owner's words do not start the filer.
    const agentWait: TaskState = { ...held, status: "waiting_owner", waiting: { kind: "reply", run: "r1", wait: "o:reply:q", requester: { kind: "agent", agent: B, task: T } } };
    expect(taskStep(agentWait, byOwner).effects).toEqual([]);
  });
});

describe("dispatch rules (shells)", () => {
  let w: World;
  afterEach(async () => w?.close());
  const comments = (task: TaskId) => w.q("select body, kind from core.comments where task_id = $1 order by at, id", [task]);
  const runs = (task: TaskId) => w.q("select 1 from core.attempts where task_id = $1", [task]);

  test("a check-in's comment wakes its agent's other task; that task's comment back wakes nothing, so it cannot loop", async () => {
    w = await world();
    const a = await w.agent("a");
    const inputs = async (task: TaskId) => (await w.q("select 1 from core.inputs where task_id = $1", [task])).length;
    const run = async (task: TaskId) => {
      const id = randomUUID();
      const item = `work:${a}:${task}:${id}`;
      await w.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [w.ws, item, a, task]);
      await w.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, fence) values ($1, $2, $3, $4, $2, $5, 'owner', 'done', 1)", [w.ws, id, a, task, item]);
      return { kind: "agent" as const, agent: a, attempt: AttemptId.parse(id) };
    };
    const quiet = { title: "t", assignee: { agent: a }, authority: "owner" as const, hold: true };
    const checkIn = await w.tx((x) => createTask(x, { ...quiet, title: "check-in", by: { kind: "schedule", schedule: "s1" } }));
    const [b, c] = [await w.tx((x) => createTask(x, { ...quiet, by: w.owner })), await w.tx((x) => createTask(x, { ...quiet, by: w.owner }))];
    const [atB, atC, atCheckIn] = [await inputs(b), await inputs(c), await inputs(checkIn)];
    await w.tx(async (x) => comment(x, b, { body: "#2972 merged: carry on", by: await run(checkIn) }));
    expect(await inputs(b)).toBe(atB + 1);
    // B's own run writing to its sibling, or back to the check-in, wakes neither.
    const fromB = await run(b);
    await w.tx((x) => comment(x, c, { body: "see B", by: fromB }));
    await w.tx((x) => comment(x, checkIn, { body: "done", by: fromB }));
    expect([await inputs(c), await inputs(checkIn)]).toEqual([atC, atCheckIn]);
    // Work someone outside asked for stays theirs when a check-in wakes it: the check-in lends no owner authority.
    const asked = await w.tx((x) => createTask(x, { ...quiet, by: w.owner, authority: "external" }));
    await w.tx(async (x) => comment(x, asked, { body: "still open?", by: await run(checkIn) }));
    expect((await w.q("select authority from core.inputs where task_id = $1", [asked])).map((r) => r.authority)).toContain("external");
    expect((await w.q("select authority from core.inputs where task_id = $1", [asked])).map((r) => r.authority)).not.toContain("owner");
  });

  test("an owner's task with no request is greeted once and starts nothing; the owner's first comment starts it", async () => {
    w = await world();
    const a = await w.agent("a");
    const task = await w.tx((x) => createTask(x, { title: "Check the invoice", assignee: { agent: a }, by: w.owner, authority: "owner", needsRequest: true }));
    expect((await comments(task)).map((c) => c.kind)).toEqual(["notice"]);
    expect(String((await comments(task))[0]?.body)).toContain("What would you like me to do?");
    expect(await runs(task)).toEqual([]);
    // Assigning it again greets nothing twice.
    await w.tx((x) => assign(x, task, { to: { agent: a }, by: w.owner, authority: "owner", needsRequest: true }));
    expect(await comments(task)).toHaveLength(1);
    await w.tx((x) => comment(x, task, { body: "Check invoice 4", by: w.owner }));
    await w.settled(task);
  });

  test("a reassignment that carries a note is not greeted: the note is the request", async () => {
    w = await world();
    const a = await w.agent("a");
    const task = await w.tx((x) => createTask(x, { title: "Later", assignee: { user: w.ownerId }, by: w.owner, authority: "owner" }));
    await w.tx(async (x) => {
      await assign(x, task, { to: { agent: a }, by: w.owner, authority: "owner", needsRequest: true, withNote: true });
      await comment(x, task, { body: "Look at invoice 4", by: w.owner });
    });
    await w.settled(task);
    expect((await comments(task)).map((c) => c.kind)).toEqual(["comment"]);
  });

  test("a task with a description, a held input or a chat is not greeted", async () => {
    w = await world();
    const a = await w.agent("a");
    const task = await w.task(a);
    await w.settled(task);
    expect(await comments(task)).toEqual([]);
    const held = await w.tx((x) => createTask(x, { title: "standing", assignee: { agent: a }, by: { kind: "system" }, authority: "owner", hold: true, needsRequest: true }));
    expect(await comments(held)).toEqual([]);
    // Only an entry point that asks for the rule gets it: a task a module or the core makes of its own is never greeted.
    const internal = await w.tx((x) => createTask(x, { title: "internal", assignee: { agent: a }, by: w.owner, authority: "owner" }));
    await w.settled(internal);
    expect(await comments(internal)).toEqual([]);
  });

  test("an empty task assigned later is greeted instead of run", async () => {
    w = await world();
    const [a, b] = [await w.agent("a"), await w.agent("b")];
    const task = await w.tx((x) => createTask(x, { title: "Later", assignee: { user: w.ownerId }, by: w.owner, authority: "owner" }));
    await w.tx((x) => assign(x, task, { to: { agent: b }, by: w.owner, authority: "owner", needsRequest: true }));
    expect((await comments(task)).map((c) => c.kind)).toEqual(["notice"]);
    expect(await runs(task)).toEqual([]);
    expect(a).toBeDefined();
  });

  test("an agent's task with no request tells its asker (the settler when nobody nearer asked), once", async () => {
    w = await world();
    const [settler, maker, worker] = [await w.agent("steward", true), await w.agent("maker"), await w.agent("worker")];
    const parent = await w.task(maker);
    await w.settled(parent);
    const by = { kind: "agent" as const, agent: maker, attempt: AttemptId.parse("run") };
    const task = await w.tx((x) => createTask(x, { title: "Empty", assignee: { agent: worker }, parent, by, authority: "owner", needsRequest: true, effect: { key: "k1", item: "i1" } }));
    expect(await runs(task)).toEqual([]);
    // Its asker (the maker, whose open task it sits under) is told; the worker starts nothing.
    expect((await w.q("select 1 from core.inputs where task_id = $1 and agent_id = $2", [parent, maker])).length).toBeGreaterThan(1);
    expect(settler).toBeDefined();
  });

  test("an agent's empty task the owner assigns later tells its asker, and the first comment runs it with the assignment", async () => {
    w = await world();
    const [maker, worker] = [await w.agent("maker"), await w.agent("worker")];
    const parent = await w.task(maker);
    await w.settled(parent);
    const by = { kind: "agent" as const, agent: maker, attempt: AttemptId.parse("run") };
    const task = await w.tx((x) => createTask(x, { title: "Later", assignee: { user: w.ownerId }, parent, by, authority: "owner" }));
    const before = Number((await w.q("select count(*)::int as n from core.inputs where task_id = $1", [parent]))[0]?.n);
    await w.tx((x) => assign(x, task, { to: { agent: worker }, by: w.owner, authority: "owner", needsRequest: true }));
    expect(Number((await w.q("select count(*)::int as n from core.inputs where task_id = $1", [parent]))[0]?.n)).toBe(before + 1);
    expect(await runs(task)).toEqual([]);
    await w.tx((x) => comment(x, task, { body: "Do it", by: w.owner }));
    await w.settled(task);
  });

  test("the greeting is sent as the agent that made the task, so it keeps that run's recipe scope", async () => {
    w = await world();
    const [maker, worker] = [await w.agent("maker"), await w.agent("worker")];
    const parent = await w.task(maker);
    await w.settled(parent);
    const by = { kind: "agent" as const, agent: maker, attempt: AttemptId.parse(String((await w.attempts(parent))[0]?.id)) };
    await w.tx((x) => createTask(x, { title: "Empty", assignee: { agent: worker }, parent, by, authority: "owner", needsRequest: true }));
    expect((await w.q("select sender->>'agent' as agent from core.inputs where task_id = $1 and body->>'kind' = 'no_request'", [parent]))).toEqual([{ agent: maker }]);
  });

  test("only the asker, an overseer or the owner start work: another agent's comment is redirected once", async () => {
    w = await world();
    const [lead, asker, worker, stranger] = [await w.agent("lead"), await w.agent("asker"), await w.agent("worker"), await w.agent("stranger")];
    await w.q("update core.agents set reports_to = $1 where id = $2", [lead, worker]);
    const made = { kind: "agent" as const, agent: asker, attempt: AttemptId.parse("run") };
    const task = await w.tx((x) => createTask(x, { title: "Work", body: "Do it", assignee: { agent: worker }, by: made, authority: "owner" }));
    await w.settled(task);
    const inputs = async () => Number((await w.q("select count(*)::int as n from core.inputs where task_id = $1", [task]))[0]?.n);
    const base = await inputs();
    const as = (agent: AgentId) => ({ kind: "agent" as const, agent, attempt: AttemptId.parse(`run-${agent}`) });
    await w.tx((x) => comment(x, task, { body: "psst", by: as(stranger) }));
    await w.tx((x) => comment(x, task, { body: "psst again", by: as(stranger) }));
    expect(await inputs()).toBe(base);
    const notes = (await comments(task)).filter((c) => c.kind === "notice");
    expect(notes).toHaveLength(1);
    expect(String(notes[0]?.body)).toContain("only asker (who asked for it) or a fleet overseer start work");
    await w.tx((x) => comment(x, task, { body: "from the asker", by: as(asker) }));
    expect(await inputs()).toBe(base + 1);
    await w.tx((x) => comment(x, task, { body: "from the owner", by: w.owner }));
    expect(await inputs()).toBe(base + 2);
    // The lead nobody manages, that others report to, is an overseer.
    await w.tx((x) => comment(x, task, { body: "from the lead", by: as(lead) }));
    expect(await inputs()).toBe(base + 3);
  });

  test("the owner's answer on an owner-held task wakes its agent filer on a part, carrying the words", async () => {
    w = await world();
    const a = await w.agent("a");
    const by = { kind: "agent" as const, agent: a, attempt: AttemptId.parse("run") };
    const task = await w.tx((x) => createTask(x, { title: "Reboot the host", assignee: { user: w.ownerId }, by, authority: "owner" }));
    const before = Number((await w.q("select count(*)::int as n from core.inputs where task_id = $1", [task]))[0]?.n);
    await w.tx((x) => comment(x, task, { body: "Reboot at 02:00", by: w.owner }));
    const parts = await w.q("select id, assignee_agent_id, assignee_user_id, parent_id, status from core.tasks where parent_id = $1", [task]);
    expect(parts).toHaveLength(1);
    expect([parts[0]?.assignee_agent_id, parts[0]?.assignee_user_id]).toEqual([a, null]);
    const part = TaskId.parse(parts[0]?.id);
    expect(await w.q("select body from core.inputs where task_id = $1 and agent_id = $2", [part, a])).toEqual([{ body: { kind: "comment", body: "Reboot at 02:00" } }]);
    // The owner's task stays the owner's, with the one comment it stored; the part is what ran.
    const owner = await w.q("select assignee_agent_id, assignee_user_id, status from core.tasks where id = $1", [task]);
    expect([owner[0]?.assignee_agent_id, owner[0]?.assignee_user_id, owner[0]?.status]).toEqual([null, w.ownerId, "open"]);
    expect(await w.q("select body from core.comments where task_id = $1", [task])).toEqual([{ body: "Reboot at 02:00" }]);
    expect(Number((await w.q("select count(*)::int as n from core.inputs where task_id = $1", [task]))[0]?.n)).toBe(before);
    await w.settled(part);
    // A second owner comment reuses the open part, and its words land once more as its input.
    await w.tx((x) => comment(x, task, { body: "Actually 03:00", by: w.owner }));
    expect(await w.q("select 1 from core.tasks where parent_id = $1", [task])).toHaveLength(1);
    expect((await w.q("select body from core.inputs where task_id = $1 and agent_id = $2", [part, a])).map((r) => (r.body as { body: string }).body)).toContain("Actually 03:00");
    await w.settled(part, 2);
  });

  test("the owner's answer on a part already waiting for them resumes its wait instead of queueing behind it", async () => {
    w = await world();
    const a = await w.agent("a");
    const by = { kind: "agent" as const, agent: a, attempt: AttemptId.parse("run") };
    const task = await w.tx((x) => createTask(x, { title: "Reboot the host", assignee: { user: w.ownerId }, by, authority: "owner" }));
    await w.tx((x) => comment(x, task, { body: "Reboot at 02:00", by: w.owner }));
    const part = TaskId.parse((await w.q("select id from core.tasks where parent_id = $1", [task]))[0]?.id);
    await w.settled(part);
    // The filer asks the owner a question on its part (as ask() does) and suspends on the answer.
    await w.tx((x) => comment(x, part, { body: "which window?", by }));
    await w.tx((x) => waitOn(x, part, { kind: "reply", run: "r-ask", wait: "o:reply:q", requester: { kind: "owner" } }));
    await w.tx((x) => comment(x, task, { body: "02:00 works", by: w.owner }));
    // The answer is the part's reply: its wait is satisfied with the owner's words, not queued as new input.
    expect((await w.q("select status, waiting_on from core.tasks where id = $1", [part]))[0]).toEqual({ status: "open", waiting_on: null });
    expect(await w.q("select payload from core.wait_results where wait = $1", ["o:reply:q"])).toEqual([{ payload: { body: "02:00 works", authority: "owner", sender: w.owner } }]);
    // No second part for the filer, and no input owes the part the words as well.
    expect(await w.q("select 1 from core.tasks where parent_id = $1 and assignee_agent_id = $2", [task, a])).toHaveLength(1);
    expect(await w.q("select 1 from core.inputs where task_id = $1 and body->>'body' = $2", [part, "02:00 works"])).toEqual([]);
  });

  test("a replay of one owner comment wakes its filer once", async () => {
    w = await world();
    const a = await w.agent("a");
    const by = { kind: "agent" as const, agent: a, attempt: AttemptId.parse("run") };
    const task = await w.tx((x) => createTask(x, { title: "Reboot the host", assignee: { user: w.ownerId }, by, authority: "owner" }));
    const id = await w.tx((x) => comment(x, task, { body: "Reboot at 02:00", by: w.owner }));
    const part = TaskId.parse((await w.q("select id from core.tasks where parent_id = $1", [task]))[0]?.id);
    const wake = (x: Parameters<Parameters<World["tx"]>[0]>[0]) =>
      applyTask(x, task, { kind: "comment", id, from: w.owner, authority: "owner", ownerPrincipal: true, body: "Reboot at 02:00" });
    await w.tx((x) => wake(x));
    expect(await w.q("select 1 from core.inputs where task_id = $1", [part])).toHaveLength(1);
    expect(await w.q("select 1 from core.tasks where parent_id = $1", [task])).toHaveLength(1);
    // Two owner comments in at once take the part and number locks in one order: neither deadlocks, and one part remains.
    await Promise.all([
      w.tx((x) => comment(x, task, { body: "one", by: w.owner })),
      w.tx((x) => comment(x, task, { body: "two", by: w.owner })),
    ]);
    expect(await w.q("select 1 from core.tasks where parent_id = $1", [task])).toHaveLength(1);
  });

  test("an agent's comment, and the owner's on a task with no filer, wake nobody new; a closed owner task only reopens", async () => {
    w = await world();
    const [a, stranger] = [await w.agent("a"), await w.agent("stranger")];
    const by = { kind: "agent" as const, agent: a, attempt: AttemptId.parse("run") };
    const filed = await w.tx((x) => createTask(x, { title: "Reboot the host", assignee: { user: w.ownerId }, by, authority: "owner" }));
    const parts = async (task: TaskId) => Number((await w.q("select count(*)::int as n from core.tasks where parent_id = $1", [task]))[0]?.n);
    // An agent's comment on the owner's task, even with inherited owner authority, is not the owner's own words.
    await w.tx((x) => comment(x, filed, { body: "psst", by: { kind: "agent" as const, agent: stranger, attempt: AttemptId.parse("other") } }));
    expect(await parts(filed)).toBe(0);
    // A task the owner filed itself has no filer: its answer wakes nobody.
    const owned = await w.tx((x) => createTask(x, { title: "Mine", assignee: { user: w.ownerId }, by: w.owner, authority: "owner" }));
    await w.tx((x) => comment(x, owned, { body: "do it", by: w.owner }));
    expect(await parts(owned)).toBe(0);
    // A closed owner task with a filer only reopens: the closed path is unchanged.
    await w.tx((x) => close(x, filed, "done", w.owner));
    await w.tx((x) => comment(x, filed, { body: "one more", by: w.owner }));
    expect(await parts(filed)).toBe(0);
    expect((await w.q("select status from core.tasks where id = $1", [filed]))[0]?.status).toBe("open");
  });

  test("a module-filed owner task's answer emits task.owner_replied and makes no part", async () => {
    w = await world();
    const a = await w.agent("a");
    // A module files it for an agent (its subscriber input names the module), and the owner takes it over.
    const task = await w.tx((x) => createTask(x, { title: "Window", assignee: { agent: a }, by: { kind: "system" }, authority: "owner", input: { body: { kind: "subscriber", module: "security", position: "1" } } }));
    await w.settled(task);
    await w.tx((x) => assign(x, task, { to: { user: w.ownerId }, by: w.owner, authority: "owner" }));
    await w.tx((x) => comment(x, task, { body: "02:00 works", by: w.owner }));
    expect((await w.q("select assignee_agent_id, assignee_user_id from core.tasks where id = $1", [task]))[0]).toEqual({ assignee_agent_id: null, assignee_user_id: w.ownerId });
    const events = await w.events("task.owner_replied");
    expect(events.map((e) => ({ module: (e.body as { module: string }).module, task: e.task_id }))).toEqual([{ module: "security", task }]);
    expect(await w.q("select 1 from core.tasks where parent_id = $1", [task])).toEqual([]);
    expect(a).toBeDefined();
  });
});
