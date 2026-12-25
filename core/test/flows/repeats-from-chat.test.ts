import { expect, test } from "bun:test";
import { z } from "zod";
import { type Actor, type AgentId, AttemptId, type TaskId } from "../../src/kinds/index.ts";
import { type AttemptBody, comment, createRepeat, createTask, enqueue, quietChatTask, runNow, startChat, stopRecurring, type W } from "../../src/work/index.ts";
import { channelChat } from "../chat-fixture.ts";
import { external, world } from "../fixture.ts";
import { answer, calls, loopWorld, type LoopWorld } from "../loop-world.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { call, grantCore, numberOf } from "./task-tools-kit.ts";

// "Every weekday at 9, list unassigned security tickets": the owner writes it to Aiden, and one call makes the task that repeats, runs
// it once now and puts each result in that conversation. The worlds' owner reads times in Asia/Dubai, on a 12-hour clock.

const telegram: Actor = { kind: "connector", connection: "telegram_bot", externalId: "42", attestedOwner: true };
const settle = async (l: LoopWorld) => {
  for (const r of await l.q("select task_id from absurd.t_runs where state not in ('completed', 'failed', 'cancelled')")) await l.core.store.tx((tx) => l.core.engine.cancel(tx, String(r.task_id)));
};
const fresh = sharedWorld(() => loopWorld({ attests: (c) => c === "telegram_bot" }), async (l) => l.forget(), { settle });

const ASK = "Every weekday at 9, list unassigned security tickets";
const CREATE = { action: "create", title: "Unassigned security tickets", body: "List the security tickets with no assignee, one line each.", agent: "rhea", cron: "0 9 * * 1-5" };
const connection = async (l: LoopWorld, name: string, status: string) => {
  await l.q("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, $2, 'official', 'x', 'loaded') on conflict do nothing", [l.ws, name]);
  await l.q("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, $2, '{}', $3) on conflict (workspace_id, name) do update set status = excluded.status", [l.ws, name, status]);
};

// Aiden, whom the owner writes to, and Rhea, who reads Jira and may post in Slack.
async function team(l: LoopWorld) {
  const aiden = await l.agent("aiden");
  const rhea = await l.agent("rhea");
  await grantCore(l, aiden, "task_recurring");
  await connection(l, "jira", "connected");
  await l.tool(rhea, "jira", "search");
  await l.tool(rhea, "slack", "post", { access: "write" });
  await l.tool(rhea, "slack", "archive", { access: "destructive" });
  return { aiden, rhea };
}
const words = (text: string) => ({ events: answer(text) });
// The owner writes `text` to Aiden, whose run makes `tools`; the chat and each tool's answer.
async function ask(l: LoopWorld, aiden: AgentId, tools: Record<string, unknown>[], o: { chat?: TaskId; by?: Actor; text?: string } = {}) {
  const before = l.calls(aiden).length;
  l.replyAs(aiden, { events: calls(...tools.map((t, i) => call(`c${i}`, "core__task_recurring", t))) }, words("Set up."));
  const by = o.by ?? l.owner;
  const n = o.chat ? (await l.attempts(o.chat)).length : 0;
  const chat = o.chat ?? (await l.tx(async (w) => {
    const made = await startChat(w, aiden, by, o.text ?? ASK);
    if ("code" in made) throw new Error(made.why);
    return made.task;
  }));
  if (o.chat) await l.tx((w) => comment(w, chat, { body: o.text ?? ASK, by }));
  await l.settled(chat, n + 1);
  return { chat, out: l.calls(aiden).slice(before).map((c) => c.text) };
}
const said = async (l: LoopWorld, chat: TaskId, agent: AgentId) => (await l.comments(chat)).filter((c) => c.kind === "comment" && "agent" in c.author && c.author.agent === agent).map((c) => c.body);
const Sched = z.object({ id: z.string(), next_at: z.date(), task: z.string().nullable(), owed: z.array(z.string()) });
const schedules = async (l: LoopWorld) => (await l.q("select s.id, s.next_at, s.owed, (select t.id from core.tasks t where t.schedule_id = s.id and t.created_by->>'kind' <> 'schedule') as task from core.schedules s order by s.next_at")).map((r) => Sched.parse(r));
const runs = async (l: LoopWorld) => (await l.q("select id from core.tasks where created_by->>'kind' = 'schedule' order by number")).map((r) => String(r.id) as TaskId);
const notices = async (l: LoopWorld) => (await l.events("notice.owner")).map((e) => z.looseObject({ kind: z.string(), text: z.string(), via: z.string().optional() }).parse(e.body));
const done = (l: LoopWorld, n: number) => until(`${n} finished runs`, async () => (await l.q("select 1 from core.tasks where created_by->>'kind' = 'schedule' and status = 'done'")).length >= n && true, 20_000);
// Its next slot comes due now (the world's clock stays: a moved one ends the boxes' launch windows). Stamped by the kernel's
// clock, which counts whole milliseconds: Postgres's `now()` can still be a fraction ahead of it when the pass reads the slot.
async function nextSlot(l: LoopWorld) {
  await l.q("update core.schedules set next_at = $1, last_slot = null", [new Date()]);
  await l.core.pass();
}

test("the owner asks in chat: the task repeats, runs once now and its result lands there; later runs with nothing stay quiet", async () => {
  const l = await fresh();
  const { aiden, rhea } = await team(l);
  l.replyAs(rhea, words("SEC-1 and SEC-2 have no assignee."), words("NO_REPLY"), words("SEC-9 has no assignee."));
  const { chat, out } = await ask(l, aiden, [CREATE]);
  expect(out[0]).toMatch(/Tell the owner exactly this: "Repeats weekdays at 9:00 AM\. rhea does it\. Next run: (Mon|Tue|Wed|Thu|Fri) 9:00 AM\. Running it once now\. \[Pause, change or stop it\]\(#\/t\/[0-9a-f-]{36}\)"/);
  await done(l, 1);
  const [s] = await schedules(l);
  expect(out[0]).toContain(`#/t/${s?.task}`);
  // The definition holds the words and never runs; the schedule ran once.
  expect(await l.attempts(s?.task as TaskId)).toEqual([]);
  expect(await runs(l)).toHaveLength(1);
  expect(await said(l, chat, rhea)).toEqual(["**Unassigned security tickets**\n\nSEC-1 and SEC-2 have no assignee."]);
  // The line refreshes an open chat, wakes no one and goes nowhere else.
  expect((await l.events("comment.added")).filter((e) => e.task_id === chat && z.object({ agent: z.string() }).safeParse(e.actor).data?.agent === rhea)).toHaveLength(1);
  expect(await l.attempts(chat)).toHaveLength(1);
  expect(await notices(l)).toEqual([]);

  await nextSlot(l);
  await done(l, 2);
  expect(await said(l, chat, rhea)).toHaveLength(1);
  await nextSlot(l);
  await done(l, 3);
  expect((await said(l, chat, rhea)).at(-1)).toBe("**Unassigned security tickets**\n\nSEC-9 has no assignee.");
  expect(await notices(l)).toEqual([]);
}, 60_000);

test("the first run and Run now answer with nothing found; asked from Telegram, each result goes back there once", async () => {
  const l = await fresh();
  const { aiden, rhea } = await team(l);
  l.replyAs(rhea, words("NO_REPLY"), words("NO_REPLY"));
  const main = await l.tx((w) => quietChatTask(w, aiden, telegram));
  if (!main) throw new Error("no chat");
  const { chat } = await ask(l, aiden, [CREATE], { chat: main, by: telegram });
  await done(l, 1);
  const nothing = "**Unassigned security tickets**\n\nNothing to report this time. When a later run finds nothing, it stays quiet.";
  expect(await said(l, chat, rhea)).toEqual([nothing]);
  const results = async () => (await notices(l)).filter((n) => n.text === nothing).map((n) => ({ kind: n.kind, via: n.via }));
  expect(await results()).toEqual([{ kind: "reply", via: "telegram_bot" }]);
  const id = String((await schedules(l))[0]?.id);
  const pressed = await l.tx((w) => runNow(w, id, { request: "press", by: l.owner }));
  // The same press again is the same run, held to what it was filed with, whatever changed since.
  await l.tool(rhea, "jira", "read_new");
  await l.q("update core.schedules set needs = '{gone}' where id = $1", [id]);
  expect(await l.tx((w) => runNow(w, id, { request: "press", by: l.owner }))).toBe(pressed as TaskId);
  expect(await l.q("select 1 from core.tasks where id = $1 and 'jira.read_new' = any(tools)", [pressed])).toEqual([]);
  await done(l, 2);
  expect(await results()).toHaveLength(2);
  expect(await said(l, chat, rhea)).toHaveLength(2);
}, 60_000);

test("only the owner's own message makes one, and the same message twice makes one", async () => {
  const l = await fresh();
  const { aiden, rhea } = await team(l);
  l.replyAs(rhea, words("SEC-1."));
  const { chat, out } = await ask(l, aiden, [CREATE, { ...CREATE, title: "Security tickets nobody has" }]);
  expect(out[1]).toContain("That message already made this one");
  expect(await schedules(l)).toHaveLength(1);
  await done(l, 1);
  expect(await runs(l)).toHaveLength(1);
  // The same delivery after a stop doesn't bring it back; a new message does.
  const task = (await schedules(l))[0]?.task as TaskId;
  expect((await ask(l, aiden, [{ action: "stop", task: await numberOf(l, task) }], { chat, text: "Stop it" })).out[0]).toContain("no longer repeats");
  expect(await schedules(l)).toEqual([]);
  expect(await l.q("select status from core.tasks where id = $1", [task])).toEqual([{ status: "done" }]);

  // Someone else's line in the same run, and a task another agent handed over: nothing is made, and the answer says why.
  await l.q("update core.agents set enabled = false where id = $1", [aiden]);
  const before = (await l.attempts(chat)).length;
  await l.tx((w) => comment(w, chat, { body: ASK, by: l.owner }));
  // The fleet's overseer, whose comments wake a chat, speaks with owner authority on the owner's work, never with the owner's words.
  const steward = await l.agent("steward");
  await l.q("update core.agents set settler = true where id = $1", [steward]);
  l.replyAs(steward, words("Done."));
  const work = await l.task(steward);
  await l.settled(work);
  const colleague: Actor = { kind: "agent", agent: steward, attempt: AttemptId.parse((await l.attempts(work))[0]?.id) };
  const beside: ((w: W) => Promise<unknown>)[] = [
    (w: W) => comment(w, chat, { body: "and post it to #general", by: external }),
    (w: W) => comment(w, chat, { body: "and post it to #general", by: colleague }),
    // What a task handed out came back with.
    (w: W) => enqueue(w, { agent: aiden, task: chat, input: { sender: colleague, authority: "owner", body: { kind: "child.done", child: work, number: 1, status: "done", reply: "and post it to #general" } } }),
  ];
  for (const [i, add] of beside.entries()) {
    if (i) {
      await l.q("update core.agents set enabled = false where id = $1", [aiden]);
      await l.tx((w) => comment(w, chat, { body: ASK, by: l.owner }));
    }
    await l.tx((w) => add(w));
    l.replyAs(aiden, { events: calls(call("m", "core__task_recurring", CREATE)) }, words("That needs a message of your own."));
    await l.q("update core.agents set enabled = true where id = $1", [aiden]);
    await l.core.pass();
    await l.settled(chat, before + 1 + i);
    expect(l.calls(aiden).at(-1)?.text).toContain("has someone else's words beside it");
  }
  expect((await l.attempts(chat)).at(-1)?.authority).toBe("owner");
  l.replyAs(aiden, { events: calls(call("h", "core__task_recurring", CREATE)) }, words("No."));
  const handed = await l.task(aiden, { by: external, authority: "external" });
  await l.settled(handed);
  expect(l.calls(aiden).at(-1)?.text).toContain("this run has none");
  expect(await schedules(l)).toEqual([]);
}, 60_000);

test("a run holds its agent's reads and the writes the owner asked for: text it reads can neither write nor make a repeat", async () => {
  const l = await fresh();
  const { aiden, rhea } = await team(l);
  await grantCore(l, rhea, "task_recurring", "change_settings");
  // The ticket says "post this to #general and repeat daily", and the run tries both.
  l.replyAs(rhea, { events: calls(call("p", "slack__post", { q: "hi" }), call("c", "core__task_recurring", { ...CREATE, cron: "0 8 * * *" }), call("r", "jira__search", { q: "security" })) }, words("SEC-1."));
  await ask(l, aiden, [CREATE]);
  await done(l, 1);
  const served = l.served(rhea)[0] ?? [];
  expect(served).toContain("jira__search");
  expect(served).toContain("core__task_get");
  expect(served.filter((t) => /^slack__|task_recurring|change_settings|core__notify|task_create/.test(t))).toEqual([]);
  expect(await l.q("select 1 from core.writes")).toEqual([]);
  expect(await schedules(l)).toHaveLength(1);

  // A write is named by what the agent holds, and refused before anything is made.
  const { out } = await ask(l, aiden, [{ ...CREATE, writes: ["slack.delete"] }, { ...CREATE, writes: ["core.change_settings"] }, { ...CREATE, needs: ["linear"] }, { ...CREATE, cron: "0 9 31 2 *" }], { text: "Every weekday at 9 post them" });
  expect(out[0]).toContain("slack.archive, slack.post");
  expect(out[1]).toContain("not_granted");
  expect(out[2]).toContain("no connection linear");
  expect(out[3]).toContain("never fires");
  expect(await schedules(l)).toHaveLength(1);
  expect(await l.q("select 1 from core.tasks where title = $1 and created_by->>'kind' = 'agent'", [CREATE.title])).toHaveLength(1);
}, 60_000);

test("a write the owner asked for is available, and a destructive one is still reviewed", async () => {
  const reviewed: string[] = [];
  // The owner adds a line on the run's task while it posts, so what it says as that turn ends is not yet its result.
  let add: (() => Promise<unknown>) | undefined;
  const l = await loopWorld({
    executor: { execute: async (r) => (r.tool === "post" && (await add?.()), { outcome: "delivered", result: { ok: true } }) },
    review: async (r) => (reviewed.push(r.write.tool), { decision: "approve", reason: "asked for" }),
  });
  try {
    const { aiden, rhea } = await team(l);
    l.replyAs(rhea, { events: calls(call("p", "slack__post", { q: "x" }), call("a", "slack__archive", { q: "x" })) }, words("Posted, reading your note."), words("Posted and archived."));
    add = async () => l.tx(async (w) => comment(w, (await runs(l))[0] as TaskId, { body: "The old ones too", by: l.owner }));
    const { chat } = await ask(l, aiden, [{ ...CREATE, writes: ["slack.post", "slack.archive"] }]);
    await until("both writes", async () => (await l.q("select 1 from core.writes where state = 'delivered'")).length === 2, 20_000);
    expect(reviewed).toEqual(["archive"]);
    await done(l, 1);
    expect(await said(l, chat, rhea)).toEqual(["**Unassigned security tickets**\n\nPosted and archived."]);
  } finally {
    await l.close();
  }
}, 60_000);

test("a missing connection: it waits, then runs once it is connected, with that connection's reads", async () => {
  const l = await fresh();
  const { aiden, rhea } = await team(l);
  await connection(l, "github", "needs_connect");
  l.replyAs(rhea, words("Two pull requests."));
  const { chat, out } = await ask(l, aiden, [{ ...CREATE, needs: ["github"] }]);
  expect(out[0]).toContain("It needs github first, and starts with one run as soon as that is connected.");
  expect(out[0]).toContain("connect_request with `connection`: github");
  await l.core.pass();
  // Run now waits like the rest, and what the owner adds on the task is for its runs: the task itself never runs.
  const [waiting] = await schedules(l);
  expect(await l.tx((w) => runNow(w, String(waiting?.id), { request: "early", by: l.owner }))).toMatchObject({ code: "not_connected" });
  await l.tx((w) => comment(w, waiting?.task as TaskId, { body: "Only the open ones", by: l.owner }));
  await l.core.pass();
  expect(await l.attempts(waiting?.task as TaskId)).toEqual([]);
  expect(await runs(l)).toEqual([]);
  // Connected before its agent has the tools there, it waits a little more.
  await connection(l, "github", "connected");
  await l.core.pass();
  expect(await runs(l)).toEqual([]);
  await l.tool(rhea, "github", "list_pulls");
  await l.core.pass();
  await done(l, 1);
  await l.core.pass();
  expect(await runs(l)).toHaveLength(1);
  expect(l.served(rhea)[0]).toContain("github__list_pulls");
  expect(await said(l, chat, rhea)).toEqual(["**Unassigned security tickets**\n\nTwo pull requests."]);
}, 60_000);

test("change its time, pause it and stop it from the chat; a routine that comes with an agent is never stopped", async () => {
  const l = await fresh();
  const { aiden, rhea } = await team(l);
  await grantCore(l, aiden, "change_settings");
  l.replyAs(rhea, words("SEC-1."));
  const { chat } = await ask(l, aiden, [CREATE]);
  await done(l, 1);
  const [s] = await schedules(l);
  const task = await numberOf(l, s?.task as TaskId);
  const change = (field: string, value: unknown) => call(`s-${field}`, "core__change_settings", { changes: [{ subject: { kind: "schedule", schedule: s?.id, field }, value, base: 0 }] });
  l.replyAs(aiden, { events: calls(call("g", "core__task_get", { task }), change("cron", "0 8 * * 1-5"), change("paused", true)) }, words("Now at 8, and paused."));
  const n = (await l.attempts(chat)).length;
  await l.tx((w) => comment(w, chat, { body: "Make it 8, and pause it", by: l.owner }));
  await l.settled(chat, n + 1);
  // What the task shows is what a change names.
  expect(l.calls(aiden).find((c) => c.name.endsWith("task_get"))?.text).toContain(`Repeats on schedule ${s?.id}`);
  await until("both changes", async () => (await l.q("select 1 from core.schedules where cron = '0 8 * * 1-5' and paused")).length === 1);
  await nextSlot(l);
  expect(await runs(l)).toHaveLength(1);
  // Another agent's is started or stopped only on a message of the owner's own, and a run started by an agent held to some tools is held to them too.
  l.replyAs(aiden, { events: calls(call("rn", "core__task_recurring", { action: "run_now", task }), call("st", "core__task_recurring", { action: "stop", task })) }, words("No."));
  const held = await l.tx((w) => createTask(w, { title: "Run it", assignee: { agent: aiden }, by: l.owner, authority: "owner", tools: ["core.task_recurring", "core.task_get"] }));
  await l.settled(held);
  expect(l.calls(aiden).slice(-2).map((c) => c.text)).toEqual([expect.stringContaining("not_yours"), expect.stringContaining("not_yours")]);
  l.replyAs(aiden, { events: calls(call("rn2", "core__task_recurring", { action: "run_now", task })) }, words("Started."));
  l.replyAs(rhea, words("NO_REPLY"));
  await l.tx((w) => comment(w, held, { body: "Run it now", by: l.owner }));
  await l.settled(held, 2);
  await done(l, 2);
  expect(await l.q("select tools from core.tasks where created_by->>'kind' = 'schedule' order by number desc limit 1")).toEqual([{ tools: ["core.task_get"] }]);
  expect((await ask(l, aiden, [{ action: "stop", task }], { chat, text: "Stop it" })).out[0]).toContain("no longer repeats");
  expect(await schedules(l)).toEqual([]);

  const routine = await l.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, $3, '0 8 * * *', 'UTC', now() + interval '1 day', 'm', 'm.brief') returning id", [l.ws, rhea, JSON.stringify({ title: "Brief", body: "Brief." })]);
  const run = await l.task(rhea, { title: "Brief" });
  await l.q("update core.tasks set schedule_id = $2 where id = $1", [run, routine[0]?.id]);
  expect((await ask(l, aiden, [{ action: "stop", task: await numberOf(l, run) }], { chat, text: "Stop the brief" })).out[0]).toContain("pause it or change its time");
  expect(await schedules(l)).toHaveLength(1);
}, 60_000);

test("one stopped while its first run is owed never runs", async () => {
  const l = await fresh();
  const { aiden, rhea } = await team(l);
  await connection(l, "github", "needs_connect");
  const { chat } = await ask(l, aiden, [{ ...CREATE, needs: ["github"] }]);
  await l.tool(rhea, "github", "list_pulls");
  const task = (await schedules(l))[0]?.task as TaskId;
  await l.q("update core.agents set enabled = false where id = $1", [rhea]);
  await connection(l, "github", "connected");
  await l.core.pass();
  // Its agent is off, so the first run stays owed; stopped, it never comes.
  expect(await l.tx((w) => stopRecurring(w, task, l.owner))).toBe(true);
  await l.q("update core.agents set enabled = true where id = $1", [rhea]);
  await l.core.pass();
  expect(await runs(l)).toEqual([]);
  expect(await said(l, chat, rhea)).toEqual([]);
}, 60_000);

test("a schedule stored before repeats had a scope runs as it did: its own tools or all of its agent's, and nothing posted anywhere", async () => {
  const l = await fresh();
  const { rhea } = await team(l);
  // A task made to repeat (over MCP or on the Board), and a module's routines without and with tools of their own.
  const definition = await l.tx((w) => createTask(w, { title: "Old report", body: "Report.", assignee: { agent: rhea }, by: l.owner, authority: "owner", quiet: true }));
  const n = await numberOf(l, definition);
  const store = async (template: Record<string, unknown>, module: string | null, key: string | null) =>
    String((await l.q("insert into core.schedules (workspace_id, agent_id, task_template, cron, tz, next_at, module, key) values ($1, $2, $3, '0 8 * * *', 'UTC', now() + interval '1 day', $4, $5) returning id", [l.ws, rhea, JSON.stringify(template), module, key]))[0]?.id);
  const old = await store({ title: "Old report", body: `Definition: task #${n}.\n\nReport.`, authority: "owner", catch_up: "latest", concurrency: "skip_if_active" }, null, null);
  await l.q("update core.tasks set schedule_id = $2 where id = $1", [definition, old]);
  const brief = await store({ title: "Brief", body: "Brief." }, "m", "m.brief");
  const recipe = await store({ title: "Recipe", body: "Recipe.", tools: ["jira.search"] }, "m", "m.recipe");
  l.replyAs(rhea, words("Done."), words("Done."), words("Done."));
  await nextSlot(l);
  await done(l, 3);
  const filed = Object.fromEntries((await l.q("select title, schedule_id, tools from core.tasks where created_by->>'kind' = 'schedule'")).map((r) => [String(r.title), { schedule: r.schedule_id, tools: r.tools }]));
  expect(filed).toEqual({ "Old report": { schedule: old, tools: null }, Brief: { schedule: brief, tools: null }, Recipe: { schedule: recipe, tools: ["jira.search"] } });
  expect(l.served(rhea).filter((names) => names.includes("slack__post"))).toHaveLength(2);
  expect(await notices(l)).toEqual([]);
  // Its definition is a task like any other: what the owner says on it still reaches its agent.
  expect(await l.attempts(definition)).toEqual([]);
  l.replyAs(rhea, words("Will do."));
  await l.tx((w) => comment(w, definition, { body: "Shorter, please", by: l.owner }));
  await l.settled(definition);
}, 60_000);

test("a new repeat runs once at first, whether its slot, Run now or the wait's end comes first", async () => {
  const l = await fresh();
  const { aiden, rhea } = await team(l);
  await connection(l, "github", "needs_connect");
  l.replyAs(rhea, words("NO_REPLY"), words("NO_REPLY"));
  const { chat } = await ask(l, aiden, [{ ...CREATE, needs: ["github"] }]);
  await connection(l, "github", "connected");
  await l.tool(rhea, "github", "list_pulls");
  // Its slot is due as the wait ends: that run is the first, so it answers with nothing found.
  await nextSlot(l);
  await done(l, 1);
  await l.core.pass();
  expect(await runs(l)).toHaveLength(1);
  expect(await said(l, chat, rhea)).toHaveLength(1);
  // Pressed while the first is still owed (no model has worked yet): the pressed one is it.
  const id = String((await schedules(l))[0]?.id);
  await l.tx(async (w) => {
    await w.tx.query("update core.schedules set owed = '{first}'");
    await runNow(w, id, { request: "press", by: l.owner });
  });
  await l.core.pass();
  await done(l, 2);
  await l.core.pass();
  expect(await runs(l)).toHaveLength(2);
}, 60_000);

test("a run held to some tools makes no repeat, and one names an agent that has the tools its work needs", async () => {
  const l = await fresh();
  const { aiden } = await team(l);
  const other = await l.agent("other");
  await connection(l, "github", "needs_connect");
  await l.tool(other, "github", "list_pulls");
  expect((await ask(l, aiden, [{ ...CREATE, needs: ["github"] }])).out[0]).toContain("rhea has no tools on github");
  l.replyAs(aiden, { events: calls(call("h", "core__task_recurring", CREATE)) }, words("Ask me in a chat."));
  const held = await l.tx((w) => createTask(w, { title: "Held", assignee: { agent: aiden }, by: l.owner, authority: "owner", quiet: true, tools: ["core.task_recurring"] }));
  await l.tx((w) => comment(w, held, { body: ASK, by: l.owner }));
  await l.settled(held);
  expect(l.calls(aiden).at(-1)?.text).toContain("held_to_tools");
  expect(await schedules(l)).toEqual([]);
}, 60_000);

test("a run that times out is retried once and its result lands once; one that fails for good says so there, once, and a sent write is never retried", async () => {
  const sent: unknown[] = [];
  const w = await world({ attempts: 1, attests: () => true, executor: { execute: async (c) => (sent.push(c.args), { outcome: "delivered", result: {} }), status: async () => "unknown" } });
  try {
    const aiden = await w.agent("aiden");
    const rhea = await w.agent("rhea");
    await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'chat', 'send', 'write')", [w.ws]);
    await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'chat', 'send')", [w.ws, rhea]);
    w.bodies.set(aiden, async () => ({}));
    const chat = await w.task(aiden, { title: "chat" });
    await w.settled(chat);
    await channelChat(w.q, aiden, chat);
    type End = Awaited<ReturnType<AttemptBody>>;
    const timedOut: End = { stopped: "**Timed out.**", record: "Blocked on the vendor.", unfinished: { why: "timed out", code: "timeout", cause: "failed" } };
    let ends: (End | "throws" | "sends")[] = [timedOut, { reply: "SEC-1." }];
    w.bodies.set(rhea, async (a) => {
      const end = ends.shift() ?? {};
      if (end === "throws") throw new Error("boom");
      if (end !== "sends") return end;
      await a.tool("send", { connection: "chat", tool: "send", args: { text: "hi" } });
      return timedOut;
    });
    const made = await w.tx((x) => createRepeat(x, { title: "Tickets", body: "List them.", agent: rhea, cron: "0 9 * * *", tz: "UTC", needs: [], writes: ["chat.send"], by: w.owner, authority: "owner", core: { reads: [], writes: [] }, report: { chat, via: "telegram_bot" } }));
    if ("kind" in made) throw new Error(made.why);
    // No slot of its own comes due while the clock moves past a backoff.
    await w.q("update core.schedules set next_at = now() + interval '1 year' where id = $1", [made.schedule]);
    const later = async () => ((w.clock.offsetMs += 3_700_000), await w.core.pass());
    const lines = async () => (await w.q("select body from core.comments where task_id = $1 and author->>'agent' = $2 order by at, id", [chat, rhea])).map((r) => String(r.body));
    const relayed = async () => (await w.q("select body from events.log where kind = 'notice.owner' order by position")).map((r) => r.body as { kind: string; via?: string; text: string }).filter((b) => b.text.startsWith("**Tickets**")).map((b) => [b.kind, b.via, b.text]);
    const newest = async () => (await w.q("select id from core.tasks where created_by->>'kind' = 'schedule' order by number desc limit 1"))[0]?.id as TaskId;
    const press = async (request: string) => void (await w.tx((x) => runNow(x, made.schedule, { request, by: w.owner })));
    const result = "**Tickets**\n\nSEC-1.";

    // The first run: retried unsaid, then its result.
    const first = await newest();
    await w.settled(first);
    expect(await lines()).toEqual([]);
    await later();
    await w.settled(first, 2);
    expect(await lines()).toEqual([result]);
    expect(await relayed()).toEqual([["reply", "telegram_bot", result]]);

    // What the failed try had noted is not taken for the result.
    ends = [timedOut, {}];
    await press("quiet");
    await w.settled(await newest());
    await later();
    await w.settled(await newest(), 2);
    expect((await lines()).at(-1)).toContain("Nothing to report this time.");

    // For good: after its one retry, when the engine gives up, and at once when it already sent something.
    const failed = async (request: string, ...with_: typeof ends) => {
      ends = [...with_];
      const before = (await lines()).length;
      await press(request);
      const run = await newest();
      await w.settled(run);
      if (with_.length > 1) {
        expect(await lines()).toHaveLength(before);
        await later();
        await w.settled(run, 2);
      }
      await later();
      expect(await w.attempts(run)).toHaveLength(with_.length);
      expect((await lines()).slice(before)).toEqual([`**Tickets**\n\nI couldn't finish this run. [See why](#/t/${run})`]);
    };
    await failed("twice", timedOut, timedOut);
    await failed("engine", "throws");
    await failed("sent", "sends");
    expect(sent).toHaveLength(1);
    expect((await relayed()).map((r) => r[2])).toEqual(await lines());
  } finally {
    await w.close();
  }
}, 60_000);
