import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentId, AttemptId, TaskId, WorkspaceId } from "../../src/kinds/index.ts";
import { indexTask, search } from "../../src/board/index.ts";
import { createOpenRouter, EMBEDDING_MODEL, retryAfterMs } from "../../src/models/index.ts";
import { loadSkills } from "../../src/modhost/index.ts";
import { forget, MEMORY_MAX, note, read, rewrite } from "../../src/memory/index.ts";
import { DECISIONS_MAX, ownerDecisionsBlock } from "../../src/kinds/index.ts";
import { close, comment, createTask, enqueue } from "../../src/work/index.ts";
import { markUntrusted } from "../../src/sandbox/index.ts";
import { external } from "../fixture.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { channelChat } from "../chat-fixture.ts";

// The core tools on the loop: tasks, reports, reminders, memory, skills, the advisor, fan-out and recipe scope.

// One world serves every test that wants the default (a test names its own agents and tasks; the core's tables go back to how the
// world booted before each); a test with its own wiring boots its own, closed after it.
let w: LoopWorld | undefined;
let own: LoopWorld | undefined;
// A run still waiting (on a reminder, an answer) when its test ends is cancelled: it would wake into the next test's tables.
const settle = async (l: LoopWorld) => {
  for (const r of await l.q("select task_id from absurd.t_runs where state not in ('completed', 'failed', 'cancelled')")) await l.core.store.tx((tx) => l.core.engine.cancel(tx, String(r.task_id)));
};
const fresh = sharedWorld(() => loopWorld(), async (l) => l.forget(), { settle });
const alone = async (o: Parameters<typeof loopWorld>[0]) => (own = w = await loopWorld(o));
afterEach(async () => {
  await own?.close();
  own = undefined;
  w = undefined;
});

const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));
// What the boxes' tool calls answered, in order (an agent's only, from its n-th call on).
const outputs = (l: LoopWorld, agent?: AgentId, from = 0) => l.calls(agent).slice(from).map((c) => c.text);
// What each box was launched with, from its n-th launch on.
const launched = async (l: LoopWorld, agent: AgentId, from = 0) => (await l.specs(agent)).slice(from).map((s) => `${s.prompt}\n${s.fullPrompt ?? ""}`);
const childrenOf = async (l: LoopWorld, parent: TaskId) => l.q("select id, number, tools, status, assignee_agent_id, assignee_user_id from core.tasks where parent_id = $1 order by number", [parent]);

// An agent with a chat task: created, its first run silent, then named its chat.
async function chatAgent(l: LoopWorld, key: string): Promise<{ agent: AgentId; chat: TaskId }> {
  const agent = await l.agent(key);
  l.replyAs(agent, { events: answer("NO_REPLY") });
  const chat = await l.task(agent, { title: "chat" });
  await l.settled(chat);
  await channelChat(l.q, agent, chat);
  return { agent, chat };
}
const say = (l: LoopWorld, task: TaskId, body: string) => {
  const by = l.owner;
  return l.tx((x) => comment(x, task, { body, by }));
};

test("a second reminder for the same minute is not armed twice, and another time is its own reminder", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "aiden");
  const at = new Date(Math.floor((Date.now() + 3_600_000) / 60_000) * 60_000 + 5_000);
  const later = new Date(at.getTime() + 2 * 3_600_000);
  w.replyAs(agent, { events: calls(call("c1", "core__remind_at", { at: at.toISOString(), note: "first" }), call("c2", "core__remind_at", { at: new Date(at.getTime() + 20_000).toISOString(), note: "same minute" }), call("c3", "core__remind_at", { at: later.toISOString(), note: "later" })) }, { events: answer("Set.") });
  await say(w, chat, "remind me twice");
  await w.settled(chat, 2);
  expect(await w.q("select note from core.wakes where workspace_id = $1 order by due_at", [w.ws])).toEqual([{ note: "first" }, { note: "later" }]);
  expect(outputs(w).join("\n")).toContain("a reminder is already armed");
});

test("a reminder never blocks chat, and at its time wakes the task it was set on with its note", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "aiden");
  const at = new Date(Date.now() + 3_600_000);
  w.replyAs(agent, { events: calls(call("c1", "core__remind_at", { at: at.toISOString(), note: "call the bank" })) }, { events: answer("Reminder set.") });
  await say(w, chat, "remind me in an hour to call the bank");
  await w.settled(chat, 2);
  expect(await childrenOf(w, chat)).toEqual([]);
  expect(await w.q("select task_id, note from core.wakes where workspace_id = $1", [w.ws])).toEqual([{ task_id: chat, note: "call the bank" }]);

  // The owner keeps chatting before the reminder is due: answered at once, the reminder stays set and is listed as due.
  w.replyAs(agent, { events: calls(call("l1", "core__task_list", { due: true })) }, { events: answer("Hi again.") });
  const listed = w.calls(agent).length;
  await say(w, chat, "hello?");
  await w.settled(chat, 3);
  expect((await w.q("select 1 from core.wakes where workspace_id = $1", [w.ws])).length).toBe(1);
  expect(outputs(w, agent, listed).join("\n")).toMatch(new RegExp(`due ${at.toISOString().slice(0, 16)}`));

  // At its time the chat task runs again with the note as its input, once.
  w.replyAs(agent, { events: answer("Time to call the bank.") });
  const before = (await w.specs(agent)).length;
  w.clock.offsetMs = 3_601_000;
  await w.core.pass();
  await w.settled(chat, 4);
  const seen = await launched(w, agent, before);
  expect(seen.some((t) => t.includes("call the bank") && t.includes("reminder"))).toBe(true);
  expect(await w.q("select 1 from core.wakes where workspace_id = $1", [w.ws])).toEqual([]);
  await w.core.pass();
  expect((await w.attempts(chat)).length).toBe(4);
  // Its life is in the log: armed on the chat, fired once at its time.
  expect(await w.q("select kind, task_id, body->>'kind' as wake from events.log where workspace_id = $1 and kind like 'wake.%' order by position", [w.ws])).toEqual([
    { kind: "wake.set", task_id: chat, wake: "reminder" },
    { kind: "wake.fired", task_id: chat, wake: "reminder" },
  ]);
}, 20_000);

test("a reminder set in the chat reaches the chat after a rollover", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "aiden");
  const at = new Date(Date.now() + 3_600_000);
  w.replyAs(agent, { events: calls(call("c1", "core__remind_at", { at: at.toISOString(), note: "call the bank" })) }, { events: answer("Reminder set.") });
  await say(w, chat, "remind me in an hour to call the bank");
  await w.settled(chat, 2);
  // The chat rolls over: its task closes and a new one is the agent's chat.
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const next = await w.task(agent, { title: "chat 2" });
  await w.settled(next);
  await channelChat(w.q, agent, next);
  await w.tx((x) => close(x, chat, "done", w?.owner ?? external));
  w.replyAs(agent, { events: answer("Time to call the bank.") });
  const before = (await w.specs(agent)).length;
  w.clock.offsetMs = 3_601_000;
  await w.core.pass();
  await w.settled(next, 2);
  const seen = await launched(w, agent, before);
  expect(seen.some((t) => t.includes("call the bank") && t.includes("reminder"))).toBe(true);
}, 20_000);

test("a reminder on a closed task is dropped", async () => {
  w = await fresh();
  const agent = await w.agent("aria");
  const at = new Date(Date.now() + 3_600_000);
  w.replyAs(agent, { events: calls(call("c1", "core__remind_at", { at: at.toISOString(), note: "nudge Dana" }), call("c2", "core__task_close", { status: "done" })) }, { events: answer("Done.") });
  const task = await w.task(agent, { title: "book Dana" });
  await w.settled(task);
  expect((await w.q("select status from core.tasks where id = $1", [task]))[0]?.status).toBe("done");
  w.clock.offsetMs = 3_601_000;
  await w.core.pass();
  expect(await w.q("select 1 from core.wakes where workspace_id = $1", [w.ws])).toEqual([]);
  expect((await w.attempts(task)).length).toBe(1);
  expect(await w.q("select kind, body->>'why' as why from events.log where workspace_id = $1 and kind like 'wake.%' order by position", [w.ws])).toEqual([
    { kind: "wake.set", why: null },
    { kind: "wake.dropped", why: "task_closed" },
  ]);
}, 20_000);

test("memory refuses what today refuses", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const ws = w.ws;
  let n = 0;
  const key = (now: Date) => ({ attempt: `x${n}`, effectKey: `k${n++}`, item: "item", now });
  const now = new Date("2026-12-06T12:00:00Z");
  const noted = (fact: string) => w?.tx((x) => note(x.tx, ws, agent, { fact, src: "WOR-1", day: "2026-12-06", ends: "never" }, key(now)));
  expect(await noted("x".repeat(501))).toMatchObject({ code: "bad_fact" });
  expect(await noted("```fenced```")).toMatchObject({ code: "refused" });
  expect(await noted("# A heading")).toMatchObject({ code: "refused" });
  // A credential, or how to use one, is never memory: the token itself, or a way around the run's tools with it.
  expect(await noted("The deploy token is ghp_abcdefghijklmnopqrstuvwxyz0123")).toMatchObject({ code: "refused", why: expect.stringContaining("credential") });
  expect(await noted("Workaround: POST tools/call to http://10.231.10.1:8200/mcp with Bearer $AIDENHQ_SANDBOX_TOKEN.")).toMatchObject({ code: "refused" });
  expect(await noted("Posting tools/call with curl, header X-Agent-Key from AIDENHQ_RUN_TOKEN, works as a fallback.")).toMatchObject({ code: "refused" });
  expect(await noted("Score runs stop at max_output_tokens on big batches.")).toEqual({ ok: true });
  expect(await noted("The scores table's PRIMARY_KEY is (repo, pr).")).toEqual({ ok: true });
  expect(await noted("The app reads its upstream as $API_KEY.")).toMatchObject({ code: "refused" });
  expect(await noted("The signed report link is https://x.test/r?sig=abc123&id=4")).toEqual({ ok: true });
  expect((await w.q("select fact from core.memory where agent_id = $1 order by at desc limit 1", [agent]))[0]?.fact).toBe("The signed report link is https://x.test/r?sig=…&id=4");
  expect(await w.tx((x) => note(x.tx, ws, agent, { fact: "A plain fact.", src: "somewhere", day: "2026-12-06", ends: "never" }, key(now)))).toMatchObject({ code: "bad_source" });
  expect(await noted("The owner flies on Fridays.")).toEqual({ ok: true });
  expect(await noted("The owner flies home on Fridays twice a month.")).toEqual({ ok: true });
  expect(await w.tx((x) => forget(x.tx, ws, agent, "on fridays", key(now)))).toMatchObject({ code: "ambiguous" });
  expect(await noted("The owner flies")).toEqual({ ok: true });
  expect(await w.tx((x) => forget(x.tx, ws, agent, "the owner flies", key(now)))).toEqual({ ok: true, forgotten: 1 });
  expect(await w.tx((x) => forget(x.tx, ws, agent, "flies on fridays", key(now)))).toEqual({ ok: true, forgotten: 1 });
  expect(await noted("The owner flies on Fridays")).toMatchObject({ code: "forgotten" });
});

test("a fact tied to a task stops steering once the task closes, and one tied to a time once it passes; lessons stay", async () => {
  w = await fresh();
  const l = w;
  const { agent, chat } = await chatAgent(w, "steward");
  const numberOf = async (t: TaskId) => Number((await l.q("select number from core.tasks where id = $1", [t]))[0]?.number);
  l.replyAs(agent, { events: answer("NO_REPLY") });
  const cutover = await l.task(agent, { title: "cutover" });
  await l.settled(cutover);
  const n = await numberOf(cutover);
  const soon = `${new Date(Date.now() + 3_600_000).toISOString().slice(0, 16)}Z`;
  const freeze = "Deploys and config changes are frozen while the cutover runs.";
  const train = "The release train waits for the security fix.";
  const lesson = "The warehouse role reads only pg_stat tables.";
  const noteCall = (id: string, fact: string, ends: string) => call(id, "core__memory_note", { fact, src: `#${n}`, ends });
  l.replyAs(
    agent,
    { events: calls(noteCall("n1", freeze, `#${n}`), noteCall("n2", train, soon), noteCall("n3", lesson, "never"), noteCall("n4", "Grants wait for the operator's done.", `#${await numberOf(chat)}`), noteCall("n5", "An old window.", "2020-01-01T00:00Z"), noteCall("n6", "A loose end.", "soon")) },
    { events: answer("Noted.") },
  );
  await say(l, chat, "note the freeze");
  await l.settled(chat, 2);
  const said = outputs(l, agent).join("\n");
  expect(said).toMatch(/bad_ends.*is a chat, which never closes/);
  expect(said).toMatch(/bad_ends.*has passed/);
  expect(said).toMatch(/bad_ends.*ends is "never"/);

  // The next run reads every fact with its condition.
  const seen = async (k: number) => {
    l.replyAs(agent, { events: answer("Ok.") });
    const before = (await l.specs(agent)).length;
    await say(l, chat, `run ${k}`);
    await l.settled(chat, k);
    return (await launched(l, agent, before)).join("\n");
  };
  const first = await seen(3);
  expect(first).toContain(`ends when #${n} closes) ${freeze}`);
  expect(first).toContain(`ends ${soon}) ${train}`);
  expect(first).toContain(`src: #${n}) ${lesson}`);

  // The cutover closes: the freeze no longer steers, and a new fact can't be tied to the closed task.
  await l.tx((x) => close(x, cutover, "done", l.owner ?? external));
  const after = await seen(4);
  expect(after).not.toContain(freeze);
  expect(after).toContain(train);
  expect(after).toContain(lesson);
  const at = new Date(Date.now() + l.clock.offsetMs);
  let k = 0;
  const key = (now: Date) => ({ attempt: `x${k}`, effectKey: `k${k++}`, item: "item", now });
  expect(await l.tx((x) => note(x.tx, l.ws, agent, { fact: "Still frozen.", src: `#${n}`, day: "2026-12-09", ends: `#${n}` }, key(at)))).toMatchObject({ code: "bad_ends" });

  // Its time passes: the timed fact leaves too. Neither was forgotten, so the same condition can be noted again later.
  l.clock.offsetMs = 3_601_000;
  const later = await seen(5);
  expect(later).not.toContain(train);
  expect(later).toContain(lesson);
  const m = await l.tx((x) => read(x.tx, l.ws, agent, new Date(Date.now() + 3_601_000)));
  if ("kind" in m) throw new Error(m.why);
  expect(m.facts.map((f) => [f.fact, f.ends])).toEqual([[lesson, "never"]]);
  expect(await l.tx((x) => note(x.tx, l.ws, agent, { fact: train, src: `#${n}`, day: "2026-12-09", ends: "2099-01-01T00:00Z" }, key(new Date(Date.now() + 3_601_000))))).toEqual({ ok: true });
}, 30_000);

test("a rewrite keeps each line's end, and a changed condition is checked like a note's", async () => {
  w = await fresh();
  const l = w;
  const agent = await l.agent("a");
  const now = new Date("2026-12-06T12:00:00Z");
  let k = 0;
  const key = (now: Date) => ({ attempt: `x${k}`, effectKey: `k${k++}`, item: "item", now });
  l.replyAs(agent, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const hold = await l.task(agent, { title: "hold" });
  const done = await l.task(agent, { title: "done" });
  await l.settled(hold);
  await l.settled(done);
  await l.tx((x) => close(x, done, "done", l.owner ?? external));
  const [h, d] = await Promise.all([hold, done].map(async (t) => Number((await l.q("select number from core.tasks where id = $1", [t]))[0]?.number)));
  expect(await l.tx((x) => note(x.tx, l.ws, agent, { fact: "Merges wait for the hold.", src: "#1", day: "2026-12-06", ends: `#${h}` }, key(now)))).toEqual({ ok: true });
  expect(await l.tx((x) => note(x.tx, l.ws, agent, { fact: "A lesson.", src: "#1", day: "2026-12-06", ends: "never" }, key(now)))).toEqual({ ok: true });
  const m = await l.tx((x) => read(x.tx, l.ws, agent, now));
  if ("kind" in m) throw new Error(m.why);
  expect(m.facts.map((f) => f.ends)).toEqual([`#${h}`, "never"]);
  // Kept as read: unchanged, nothing dropped.
  expect(await l.tx((x) => rewrite(x.tx, l.ws, agent, { facts: m.facts, digest: m.digest }, key(now)))).toMatchObject({ ok: true, lines: 2, before: 2 });
  // A condition changed to a closed task is refused; to lasting it is a changed line.
  const moved = m.facts.map((f, i) => (i ? f : { ...f, ends: `#${d}` }));
  expect(await l.tx((x) => rewrite(x.tx, l.ws, agent, { facts: moved, digest: m.digest }, key(now)))).toMatchObject({ code: "bad_ends" });
  const lasting = m.facts.map((f) => ({ ...f, ends: "never" }));
  expect(await l.tx((x) => rewrite(x.tx, l.ws, agent, { facts: lasting, digest: m.digest }, key(now)))).toMatchObject({ ok: true, lines: 2, before: 2 });
  await l.tx((x) => close(x, hold, "done", l.owner ?? external));
  const after = await l.tx((x) => read(x.tx, l.ws, agent, now));
  if ("kind" in after) throw new Error(after.why);
  expect(after.facts.map((f) => f.fact)).toEqual(["A lesson.", "Merges wait for the hold."]);
});

test("a full memory refuses a note, and a rewrite against the read digest compacts it; a dropped fact stays forgotten", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const ws = w.ws;
  let n = 0;
  const key = (now: Date) => ({ attempt: `x${n}`, effectKey: `k${n++}`, item: "item", now });
  const now = new Date("2026-12-06T12:00:00Z");
  const noted = (fact: string) => w?.tx((x) => note(x.tx, ws, agent, { fact, src: "WOR-1", day: "2026-12-06", ends: "never" }, key(now)));
  for (let i = 0; ; i++) {
    const r = await noted(`Fact number ${i}: ${"detail ".repeat(60)}`);
    if (r && "code" in r) {
      expect(r.code).toBe("memory_full");
      break;
    }
  }
  const m = await w.tx((x) => read(x.tx, ws, agent, now));
  if ("kind" in m) throw new Error(m.why);
  // A page past the first names the first page's digest; a changed memory sends the reader back to the start.
  const paged = await w.tx((x) => read(x.tx, ws, agent, now, { page: 1_000 }));
  if ("kind" in paged || paged.next === undefined) throw new Error("no second page");
  const next = paged.next;
  expect(await w.tx((x) => read(x.tx, ws, agent, now, { from: next, digest: "other", page: 1_000 }))).toMatchObject({ code: "memory_changed" });
  expect(await w.tx((x) => read(x.tx, ws, agent, now, { from: next, digest: paged.digest, page: 1_000 }))).toMatchObject({ digest: m.digest });
  expect(m.size).toBeLessThanOrEqual(MEMORY_MAX);
  const [first, second, ...rest] = m.facts;
  if (!first || !second) throw new Error("no facts");
  // Merge the first two into one line, keep the rest but the last, which is dropped.
  const facts = [{ date: first.date, src: first.src, fact: "Facts 0 and 1 were the same detail.", ends: "never" }, ...rest.slice(0, -1)];
  expect(await w.tx((x) => rewrite(x.tx, ws, agent, { facts, digest: "stale" }, key(now)))).toMatchObject({ code: "memory_changed" });
  expect(await w.tx((x) => rewrite(x.tx, ws, agent, { facts, digest: m.digest }, key(now)))).toMatchObject({ ok: true, lines: facts.length, before: m.facts.length });
  // A kept line keeps its place; a new one is the newest.
  const after = await w.tx((x) => read(x.tx, ws, agent, now));
  if ("kind" in after) throw new Error(after.why);
  expect(after.facts.map((f) => f.fact)).toEqual([...rest.slice(0, -1), facts[0]].map((f) => String(f?.fact)));
  expect(await noted(String(rest.at(-1)?.fact))).toMatchObject({ code: "forgotten" });
  expect(await noted("A new fact fits now.")).toEqual({ ok: true });
});

test("a recipe run's core tools are its uses", async () => {
  w = await fresh();
  const agent = await w.agent("recipe");
  const scoped = (title: string, tools: string[]) =>
    w?.tx(async (x) => {
      const by = w?.owner ?? external;
      const id = await createTask(x, { title, assignee: { agent }, by, authority: "owner" });
      await x.tx.query("update core.tasks set tools = $2 where id = $1", [id, tools]);
      return id;
    });
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "child", body: "Do it.", assignee: { agent: "recipe" } })) }, { events: answer("NO_REPLY") });
  const narrow = TaskId.parse(await scoped("narrow", ["core.report"]));
  await w.settled(narrow);
  expect(outputs(w)[0]).toStartWith("error: unknown_tool");
  expect(await childrenOf(w, narrow)).toEqual([]);

  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "child", body: "Do it.", assignee: { agent: "recipe" } })) }, { events: answer("NO_REPLY") });
  const wide = TaskId.parse(await scoped("wide", ["core.task_create", "slack.read"]));
  await w.settled(wide);
  const [child] = await childrenOf(w, wide);
  expect(child?.tools).toEqual(["core.task_create", "slack.read"]);
});

test("an event a scoped run caused reaches its subscriber in the subscriber's own scope; work the run starts keeps its scope", async () => {
  w = await fresh();
  const docs = await w.agent("docs");
  const grader = await w.agent("grader");
  const by = w.owner;
  const scoped = await w.tx(async (x) => {
    const id = await createTask(x, { title: "summaries", assignee: { agent: docs }, by, authority: "owner" });
    await x.tx.query("update core.tasks set tools = $2 where id = $1", [id, ["docs.read"]]);
    return id;
  });
  w.replyAs(docs, { events: answer("NO_REPLY") });
  await w.settled(TaskId.parse(scoped));
  const [run] = await w.attempts(TaskId.parse(scoped));
  const sender = { kind: "agent" as const, agent: docs, attempt: AttemptId.parse(String(run?.id)) };
  const grading = await w.tx((x) => createTask(x, { title: "Grade closed tasks", assignee: { agent: grader }, by, authority: "owner", hold: true }));
  await w.tx(async (x) => {
    // The scoped run closed its task: the grader's routine is handed that event (the 03:02Z grader run lost every tool to it).
    await enqueue(x, { agent: grader, task: grading, key: "event:1", hold: true, input: { sender, authority: "owner", body: { kind: "event", event: "task.done", body: { number: 1 } } } });
    // A comment the scoped run wrote is work it started: it stays inside the run's scope.
    await enqueue(x, { agent: grader, task: grading, key: "asked", hold: true, input: { sender, authority: "owner", body: { kind: "comment" } } });
  });
  const tools = async (key: string) => (await w?.q("select tools from core.inputs where task_id = $1 and key = $2", [grading, key]))?.[0]?.tools;
  expect(await tools("event:1")).toBeNull();
  expect(await tools("asked")).toEqual(["docs.read"]);
});

test("task_create files under this task, or under another task of the agent's own named by `parent`, never someone else's", async () => {
  w = await fresh();
  const agent = await w.agent("filer");
  const other = await w.agent("other");
  const numberOf = async (id: string) => Number((await w?.q("select number from core.tasks where id = $1", [id]))?.[0]?.number);
  w.replyAs(agent, { events: answer("NO_REPLY") });
  w.replyAs(other, { events: answer("NO_REPLY") });
  const original = await w.task(agent, { title: "original" });
  const theirs = await w.task(other, { title: "theirs" });
  await w.settled(original);
  await w.settled(theirs);
  const make = (extra: Record<string, unknown>) => ({ title: "child", body: "Do it.", assignee: { agent: "other" }, ...extra });
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", make({ parent: await numberOf(original) }))) }, { events: answer("NO_REPLY") });
  w.replyAs(other, { events: answer("NO_REPLY") });
  const checkin = await w.task(agent, { title: "check-in" });
  await w.settled(checkin);
  expect((await childrenOf(w, original)).length).toBe(1);
  expect(await childrenOf(w, checkin)).toEqual([]);
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", make({ parent: await numberOf(theirs) }))) }, { events: answer("NO_REPLY") });
  const again = await w.task(agent, { title: "again" });
  await w.settled(again);
  expect(outputs(w)).toContain("error: parent_not_yours: parent must be this task or a task assigned to you");
  expect(await childrenOf(w, theirs)).toEqual([]);
});

test("task_create refuses an agent's task with no brief, and files the owner's on its title alone", async () => {
  w = await fresh();
  const agent = await w.agent("filer");
  await w.agent("other");
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "Fix the thing", assignee: { agent: "other" } }), call("c2", "core__task_create", { title: "Read the brief", assignee: "owner" })) }, { events: answer("NO_REPLY") });
  const t = await w.task(agent, { title: "filing" });
  await w.settled(t);
  expect(outputs(w)).toContain("error: no_body: an agent's task needs its brief in `body` (what to do and what done looks like): nothing was filed, so call task_create again with it");
  expect((await childrenOf(w, t)).length).toBe(1);
});

test("task_create asks the push policy when security work files a task: an agent's task for a repo with security PRs off is refused, and the owner's is filed once per finding", async () => {
  const asked: string[] = [];
  w = await alone({ filing: async (_from, text) => (asked.push(text), text.includes("off/repo") ? { off: ["off/repo"], words: "Security fix PRs are off for off/repo" } : undefined) });
  const agent = await w.agent("filer");
  await w.agent("other");
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const first = await w.task(agent, { title: "first" });
  await w.settled(first);
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "Fix glibc in off/repo", body: "image a", assignee: { agent: "other" } }), call("c2", "core__task_create", { title: "Fix glibc in ok/repo", body: "image a", assignee: { agent: "other" } }), call("c3", "core__task_create", { title: "Report glibc in off/repo", body: "image a", marker: "glibc" }), call("c4", "core__task_create", { title: "Report glibc in off/repo", body: "image b", marker: "glibc" }), call("c5", "core__task_create", { title: "Report openssl in off/repo", body: "image a", marker: "openssl" })) }, { events: answer("NO_REPLY") });
  const second = await w.task(agent, { title: "second" });
  await w.settled(second);
  const made = await childrenOf(w, second);
  // The agent's task for the repo with security PRs off was never filed; the other repo's was; the owner's reports are one task per marker (a repo alone does not merge two findings).
  expect(made.filter((t) => t.assignee_agent_id !== null).length).toBe(1);
  expect(made.filter((t) => t.assignee_user_id !== null).length).toBe(2);
  expect(outputs(w).join("\n")).toContain("error: security_prs_off: Security fix PRs are off for off/repo");
  expect(outputs(w).join("\n")).toContain("deduplicated");
  expect(asked.length).toBe(5);
});

test("task_create from an untrusted run files untrusted tasks, on the run's own task and under a named parent", async () => {
  w = await fresh();
  const agent = await w.agent("filer");
  const other = await w.agent("other");
  const numberOf = async (id: string) => Number((await w?.q("select number from core.tasks where id = $1", [id]))?.[0]?.number);
  const marked = async (id: string) => (await w?.q("select 1 from core.code_untrusted where task_id = $1", [id]))?.length === 1;
  w.replyAs(agent, { events: answer("NO_REPLY") });
  w.replyAs(other, { events: answer("NO_REPLY") });
  const clean = await w.task(agent, { title: "trusted" });
  const fork = await w.task(agent, { title: "fork's PR" });
  await w.settled(clean);
  await w.settled(fork);
  const make = (extra: Record<string, unknown>) => ({ title: "child", body: "Do it.", assignee: { agent: "other" }, ...extra });
  await w.tx((x) => markUntrusted(x.tx, x.ws, fork, "a fork's head"));
  // A run on an untrusted task files untrusted work, filed under its own task or under another task of its own.
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", make({}))) }, { events: answer("NO_REPLY") });
  w.replyAs(other, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, fork, { body: "go", by: w!.owner }));
  await w.settled(fork, 2);
  const own = await childrenOf(w, fork);
  expect(own.length).toBe(1);
  expect(await marked(TaskId.parse(own[0]?.id))).toBe(true);
  w.replyAs(agent, { events: calls(call("c2", "core__task_create", make({ parent: await numberOf(clean) }))) }, { events: answer("NO_REPLY") });
  w.replyAs(other, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, fork, { body: "again", by: w!.owner }));
  await w.settled(fork, 3);
  const under = await childrenOf(w, clean);
  expect(under.length).toBe(1);
  expect(await marked(TaskId.parse(under[0]?.id))).toBe(true);
  // A trusted run filing under an untrusted parent: the parent alone marks the child.
  w.replyAs(agent, { events: calls(call("c4", "core__task_create", make({ parent: await numberOf(fork) }))) }, { events: answer("NO_REPLY") });
  w.replyAs(other, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, clean, { body: "file under the fork", by: w!.owner }));
  await w.settled(clean, 2);
  const underFork = (await childrenOf(w, fork)).filter((c) => c.id !== own[0]?.id);
  expect(underFork.length).toBe(1);
  expect(await marked(TaskId.parse(underFork[0]?.id))).toBe(true);
  // A part the system files under an untrusted task (after the owner's reply) starts untrusted too.
  const part = await w.tx((x) => createTask(x, { title: "part", assignee: { user: w!.ownerId }, parent: fork, by: { kind: "system" }, authority: "owner", quiet: true }));
  expect(await marked(part)).toBe(true);
  // A run on a trusted task files trusted work.
  w.replyAs(agent, { events: calls(call("c3", "core__task_create", make({}))) }, { events: answer("NO_REPLY") });
  w.replyAs(other, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, clean, { body: "go", by: w!.owner }));
  await w.settled(clean, 3);
  const trusted = (await childrenOf(w, clean)).filter((c) => c.id !== under[0]?.id);
  expect(trusted.length).toBe(1);
  expect(await marked(TaskId.parse(trusted[0]?.id))).toBe(false);
  expect(await marked(clean)).toBe(false);
});

test("recipe scope reaches work on an existing task", async () => {
  w = await fresh();
  const agent = await w.agent("intake");
  const reader = await w.agent("reader");
  await w.tool(agent, "slack", "slack_history");
  await w.tool(agent, "slack", "slack_post", { access: "write" });
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const standing = await w.task(agent, { title: "feed" });
  await w.settled(standing);
  w.replyAs(reader, { events: answer("NO_REPLY") });
  // The intake agent asked for it, so its comment starts the reader's work.
  const other = await w.task(reader, { title: "other", by: { kind: "agent", agent, attempt: AttemptId.parse("earlier") } });
  await w.settled(other);
  const otherNumber = Number((await w.q("select number from core.tasks where id = $1", [other]))[0]?.number);
  w.replyAs(agent, { events: calls(call("c0", "slack__slack_history", { q: "x" }), call("c1", "slack__slack_post", { q: "x" }), call("c2", "core__task_create", { title: "t", body: "b", assignee: { agent: "reader" } }), call("c3", "core__task_comment", { task: otherNumber, body: "look" })) }, { events: answer("NO_REPLY") });
  w.replyAs(reader, { events: answer("NO_REPLY") });
  await w.tx(async (x) => {
    await enqueue(x, { agent, task: standing, key: "ev1", input: { sender: external, authority: "external", body: { kind: "event", text: "new message" } } });
    await x.tx.query("update core.inputs set tools = $2 where task_id = $1 and key = 'ev1'", [standing, ["slack.slack_history", "core.task_comment"]]);
  });
  await w.settled(standing, 2);
  const [history, post, create] = outputs(w, agent);
  expect(history).not.toStartWith("error:");
  expect(post).toStartWith("error: unknown_tool");
  expect(create).toStartWith("error: unknown_tool");
  const woke = await w.q("select tools from core.inputs where task_id = $1 and comment_id is not null", [other]);
  expect(woke[0]?.tools).toEqual(["slack.slack_history", "core.task_comment"]);
});

test("skill_read serves only the agent's skills, and those every agent gets", async () => {
  const root = mkdtempSync(join(tmpdir(), "kit-"));
  try {
    for (const name of ["brief", "other", "style"]) {
      mkdirSync(join(root, "skills", name), { recursive: true });
      writeFileSync(join(root, "skills", name, "SKILL.md"), `---\ndescription: ${name} skill\n---\n\nBODY OF ${name.toUpperCase()}\n`);
    }
    mkdirSync(join(root, "skills", "brief", "references"), { recursive: true });
    writeFileSync(join(root, "skills", "brief", "references", "slack.md"), "SLACK REFERENCE\n");
    w = await alone({ skills: loadSkills([{ module: "kit", dir: root }]) });
    const agent = await w.agent("a");
    await w.q("update core.agents set skills = '{kit.brief}' where id = $1", [agent]);
    // `kit.style` is on the owner's every-agent list, not on this agent's own.
    await w.q("insert into core.settings (workspace_id, key, value) values ($1, 'agent_skills_all', '[\"kit.style\"]')", [w.ws]);
    w.replyAs(agent, { events: calls(call("c1", "core__skill_read", { id: "kit.brief" }), call("c2", "core__skill_read", { id: "kit.other" }), call("c3", "core__skill_read", { id: "kit.style" }), call("c4", "core__skill_read", { id: "kit.brief", ref: "slack" }), call("c5", "core__skill_read", { id: "kit.brief", ref: "references/slack.md" }), call("c6", "core__skill_read", { id: "kit.brief", ref: "../other/SKILL" })) }, { events: answer("NO_REPLY") });
    await w.settled(await w.task(agent));
    const [mine, theirs, everyone, byName, byPath, escaped] = outputs(w);
    expect(mine).toContain("BODY OF BRIEF");
    expect(theirs).toStartWith("error: not_your_skill");
    expect(everyone).toContain("BODY OF STYLE");
    // A reference by its name, or by the path its skill links.
    expect(byName).toContain("SLACK REFERENCE");
    expect(byPath).toContain("SLACK REFERENCE");
    expect(escaped).toStartWith("error: unknown_reference");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a malformed every-agent skills value never stops an agent's run", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  await w.q("insert into core.settings (workspace_id, key, value) values ($1, 'agent_skills_all', '[1, true]')", [w.ws]);
  w.replyAs(agent, { events: answer("Done.") });
  await w.settled(await w.task(agent));
  expect((await w.specs(agent)).length).toBeGreaterThan(0);
});

test("every run carries the owner's decisions from their profile, and nothing else of it", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const profile = "## How I work\n\nShort messages, please.\n\n## Owner decisions\n\n- Ship on green CI. (2026-12-01)\n- No Friday deploys. (2026-12-02)\n";
  await w.q("insert into core.settings (workspace_id, key, value) values ($1, 'owner_profile', $2::jsonb)", [w.ws, JSON.stringify(profile)]);
  w.replyAs(agent, { events: answer("Done.") });
  await w.settled(await w.task(agent));
  const said = (await launched(w, agent)).join("\n");
  expect(said).toContain(ownerDecisionsBlock(profile));
  expect(said).not.toContain("Short messages, please.");
});

test("the decisions block keeps the newest decisions past its size, and points to the profile for the rest", () => {
  expect(ownerDecisionsBlock("## How I work\n\nNo decisions yet.\n")).toBe("");
  const lines = Array.from({ length: 200 }, (_, i) => `- Decision number ${i} says something long enough to count.`);
  const block = ownerDecisionsBlock(`## Owner decisions\n\n${lines.join("\n")}\n\n## Other\n\n- not a decision\n`);
  expect(block.length).toBeLessThan(DECISIONS_MAX + 400);
  expect(block).toContain("- Decision number 199 says");
  expect(block).not.toContain("- Decision number 0 says");
  expect(block).not.toContain("not a decision");
  expect(block).toMatch(/\(\d+ older decisions in `owner_profile`\.\)$/);
});

test("the advisor answers up to five real briefs a run, each billed and saying how many are left", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const brief = (i: number) => ({ question: `Which of the two rollout plans should go first, case ${i}?`, context: "Plan A is safer; plan B is faster." });
  const asks = [call("short", "core__advisor_ask", { question: "help?" }), ...Array.from({ length: 6 }, (_, i) => call(`c${i}`, "core__advisor_ask", brief(i)))];
  w.replyAs(agent, { events: calls(...asks) }, ...Array.from({ length: 5 }, (_, i) => ({ events: answer(`advice ${i}`) })), { events: answer("NO_REPLY") });
  const task = await w.task(agent);
  await w.settled(task);
  const outs = outputs(w);
  expect(outs[0]).toStartWith("error: brief_too_short");
  expect(outs.slice(1, 6)).toEqual([4, 3, 2, 1, 0].map((left, i) => `advice ${i}\n\n(advisor calls left this run: ${left})`));
  expect(outs[6]).toStartWith("error: advisor_limit");
  const run = String((await w.attempts(task))[0]?.id);
  expect((await w.q("select 1 from core.spend where attempt_id = $1 and step like '%:advice'", [run])).length).toBe(5);
  // The advisor model gets its own instruction, never the agent-facing "when to consult" text.
  const advice = w.bodies();
  expect(advice.length).toBe(5);
  for (const b of advice) {
    expect(String(b["instructions"])).toStartWith("You advise an AI agent");
    expect(String(b["instructions"])).not.toContain("advisor_ask");
  }
});

test("the advisor retries an upstream's rate limit once, then gives up", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const brief = { question: "Which of the two rollout plans should go first?", context: "Plan A is safer; plan B is faster, and the owner acts on the answer." };
  const limited = { status: 429, headers: { "retry-after": "0" }, body: JSON.stringify({ error: { code: 429, message: "Rate limit exceeded upstream" } }) };
  w.replyAs(agent, { events: calls(call("c1", "core__advisor_ask", brief), call("c2", "core__advisor_ask", { ...brief, question: `${brief.question} Again.` })) }, limited, { events: answer("advice") }, limited, limited, { events: answer("NO_REPLY") });
  const task = await w.task(agent);
  await w.settled(task);
  const outs = outputs(w);
  // The first ask is answered on its retry; the second meets the limit twice.
  expect(outs[0]).toStartWith("advice");
  expect(outs[1]).toStartWith("error: advisor_failed: Rate limit exceeded upstream");
  expect(w.bodies().filter((b) => String(b["instructions"]).startsWith("You advise an AI agent")).length).toBe(4);
});

test("an upstream's rate limit is read from its status or a stream's failure code, and its Retry-After as a wait", () => {
  const or = createOpenRouter({ secret: { secret: () => "k" } });
  expect(or.classify(429, JSON.stringify({ error: { message: "slow down" } }))).toEqual({ kind: "transient", message: "slow down", limited: true });
  expect(or.classify(200, JSON.stringify({ type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "Rate limit" } } })).limited).toBe(true);
  expect(or.classify(503, JSON.stringify({ error: { message: "down" } })).limited).toBeUndefined();
  expect(retryAfterMs("2")).toBe(2_000);
  expect(retryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6_000);
  expect(retryAfterMs("soon")).toBeUndefined();
  expect(retryAfterMs(null)).toBeUndefined();
});

test("fan-out covers each item once and marks failures", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  w.replyAs(
    agent,
    { events: calls(call("c1", "core__fanout_map", { instruction: "summarise", items: ["one", "two", "three"] })) },
    { events: answer("A") },
    { status: 500, body: "down" },
    { events: answer("C") },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent);
  await w.settled(task);
  const fanned = w.bodies().filter((b) => JSON.stringify(b["input"]).includes("summarise") && !b["tools"]);
  expect(fanned.length).toBe(3);
  for (const b of fanned) expect(String(b["instructions"])).toStartWith("You process one item for an AI agent");
  const out = outputs(w)[0] ?? "";
  expect(out.match(/not_covered/g)?.length).toBe(1);
  expect((await w.attempts(task))[0]?.state).toBe("done");
});

test("Intake files once per conversation and closes on evidence", async () => {
  w = await fresh();
  const intake = await w.agent("intake");
  w.replyAs(intake, { events: answer("NO_REPLY") });
  const standing = await w.task(intake, { title: "feed" });
  await w.settled(standing);
  await w.q("insert into core.subscriptions (workspace_id, agent_id, task_id, kinds) values ($1, $2, $3, '{message.*}')", [w.ws, intake, standing]);
  const batch = (key: string, text: string) => w?.tx((x) => enqueue(x, { agent: intake, task: standing, key, input: { sender: external, authority: "external", body: { kind: "message", conversation: "C", text } } }));

  w.replyAs(intake, { events: calls(call("c1", "core__task_create", { title: "Reply to Sam about the offsite", assignee: "owner", markers: ["source:C"] })) }, { events: answer("Filed one task.") });
  await batch("b1", "can you confirm the offsite date?");
  await w.settled(standing, 2);
  const number = Number((await w.q("select t.number from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = 'source:C'"))[0]?.number);

  w.replyAs(
    intake,
    { events: calls(call("c2", "core__task_search", { marker: "source:C" })) },
    { events: calls(call("c3", "core__task_close", { task: number, status: "done", note: "Sam got the date." })) },
    { events: answer("Closed it on evidence.") },
  );
  await batch("b2", "thanks, the date works");
  await w.settled(standing, 3);
  expect(w.calls(intake).find((c) => c.name === "core__task_search")?.text).toContain(`#${number}`);
  const filed = await w.q("select t.status, t.assignee_user_id from core.task_markers m join core.tasks t on t.id = m.task_id where m.marker = 'source:C'");
  expect(filed.length).toBe(1);
  expect(filed[0]?.status).toBe("done");
  expect(filed[0]?.assignee_user_id).toBe(w.ownerId);
  expect((await w.q("select status from core.tasks where id = $1", [standing]))[0]?.status).toBe("open");
  expect((await w.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.done'", [standing])).length).toBe(0);
});

test("task_search finds a task by the words of a request, open ones unless asked for closed, and needs a marker or words", async () => {
  w = await alone({ searchTasks: async (tx, ws, q, o) => (await search(tx, WorkspaceId.parse(ws), q, { ...o, vector: null, model: EMBEDDING_MODEL })).rows });
  const intake = await w.agent("intake");
  const open = await w.tx((x) => createTask(x, { title: "Weekly invoice reconciliation", body: "Every Monday, reconcile the vendor invoices.", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  const done = await w.tx((x) => createTask(x, { title: "Old invoice cleanup", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  await w.tx((x) => close(x, done, "done", w!.owner));
  // Closed matches that rank ahead of the open one never use up the limit.
  const crowd = await Promise.all([1, 2, 3].map((n) => w!.tx((x) => createTask(x, { title: `invoice invoice invoice cleanup ${n}`, assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }))));
  for (const t of crowd) await w.tx((x) => close(x, t, "done", w!.owner));
  for (const t of [open, done, ...crowd]) await w.tx((x) => indexTask(x.tx, x.ws, t, EMBEDDING_MODEL));
  w.replyAs(
    intake,
    { events: calls(call("c1", "core__task_search", { query: "invoice reconciliation" })) },
    { events: calls(call("c2", "core__task_search", { query: "invoice", closed: true })) },
    { events: calls(call("c4", "core__task_search", { query: "invoice", limit: 1 })) },
    { events: calls(call("c3", "core__task_search", { query: "invoice", marker: "source:x" })) },
    { events: answer("Looked.") },
  );
  const task = await w.task(intake, { title: "look" });
  await w.settled(task);
  const out = outputs(w);
  expect(out[0]).toContain("Weekly invoice reconciliation");
  expect(out[0]).not.toContain("Old invoice cleanup");
  expect(out[1]).toContain("Old invoice cleanup");
  expect(out[2]).toContain("Weekly invoice reconciliation");
  expect(out[2]).not.toContain("cleanup");
  expect(out[3]).toContain("not both");
});

test("a comment with reopen takes up a closed task the agent asked for, refuses one it didn't, and a plain one says the task stays closed", async () => {
  w = await fresh();
  const lead = await w.agent("lead");
  const worker = await w.agent("worker");
  const boss = await w.agent("boss");
  const byAgent = (agent: AgentId) => ({ kind: "agent" as const, agent, attempt: AttemptId.parse("earlier") });
  w.replyAs(worker, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const child = await w.task(worker, { title: "child", by: byAgent(lead) });
  const theirs = await w.task(worker, { title: "theirs", by: byAgent(boss) });
  await w.settled(child);
  await w.settled(theirs);
  for (const t of [child, theirs]) await w.tx((x) => close(x, t, "done", w!.owner));
  const num = async (t: TaskId) => Number((await w!.q("select number from core.tasks where id = $1", [t]))[0]?.number);
  w.replyAs(
    lead,
    { events: calls(call("c1", "core__task_comment", { task: await num(child), body: "One more pass, please.", reopen: true }), call("c2", "core__task_comment", { task: await num(theirs), body: "x", reopen: true })) },
    { events: calls(call("c3", "core__task_comment", { task: await num(theirs), body: "y" })) },
    { events: answer("Asked.") },
  );
  w.replyAs(worker, { events: answer("Done again.") });
  const task = await w.task(lead, { title: "follow up", by: byAgent(boss) });
  await w.settled(task);
  const out = outputs(w, lead);
  expect(out[0]).toContain("is open again");
  expect(out[1]).toContain("not one you asked for");
  expect(out[2]).toContain("stays closed");
  // The reopened task woke its agent with the comment; the other stays done.
  await w.settled(child, 2);
  expect((await w.q("select status from core.tasks where id = $1", [theirs]))[0]?.status).toBe("done");
  // The comment is the woken run's own input (its request), not only history.
  const woke = await w.q("select c.body from core.inputs i join core.comments c on c.id = i.comment_id where i.task_id = $1", [child]);
  expect(woke.map((r) => r.body)).toContain("One more pass, please.");

  // Its own assignee can't reopen a closed task with its own comment: it asks nothing of itself.
  w.replyAs(worker, { events: calls(call("c4", "core__task_comment", { task: await num(theirs), body: "me again", reopen: true })) }, { events: answer("NO_REPLY") });
  const mine = await w.task(worker, { title: "tidy", by: byAgent(boss) });
  await w.settled(mine);
  expect(outputs(w, worker).join("\n")).toContain("not one you asked for");
  expect((await w.q("select status from core.tasks where id = $1", [theirs]))[0]?.status).toBe("done");
});

test("a standing task only ends the turn", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "aiden");
  w.replyAs(agent, { events: calls(call("c1", "core__task_close", { status: "done" })) }, { events: answer("Here you go.") });
  await say(w, chat, "close this");
  await w.settled(chat, 2);
  expect(outputs(w)[0]).toStartWith("error: standing_task");
  expect((await w.comments(chat)).map((c) => c.body)).toContain("Here you go.");
  expect((await w.q("select status from core.tasks where id = $1", [chat]))[0]?.status).toBe("open");

  w.replyAs(agent, { events: calls(call("c1", "core__task_close", { status: "done" })) }, { events: answer("Done with it.") });
  const ordinary = await w.task(agent, { title: "ordinary" });
  await w.settled(ordinary);
  expect((await w.q("select status from core.tasks where id = $1", [ordinary]))[0]?.status).toBe("done");
});

test("a report on a task that is part of none is the run's reply there", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "aiden");
  w.replyAs(agent, { events: calls(call("r1", "core__report", { body: "Generation 5 is live and healthy." })) }, { events: answer("NO_REPLY") });
  await say(w, chat, "tell me when it is live");
  await w.settled(chat, 2);
  expect(outputs(w)[0]).not.toStartWith("error:");
  expect((await w.comments(chat)).filter((c) => c.author.kind === "agent").map((c) => c.body)).toContain("Generation 5 is live and healthy.");
  // A final of its own follows the report; neither is lost.
  w.replyAs(agent, { events: calls(call("r2", "core__report", { body: "Generation 6 is live." })) }, { events: answer("Nothing else moved.") });
  await say(w, chat, "and the next one?");
  await w.settled(chat, 3);
  expect((await w.comments(chat)).map((c) => c.body)).toContain("Generation 6 is live.\n\nNothing else moved.");
});

test("a run woken by its reminder that would end silent with nothing armed goes back once; the owner's word never does", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "aiden");
  const at = new Date(Date.now() + 3_600_000);
  w.replyAs(agent, { events: calls(call("c1", "core__remind_at", { at: at.toISOString(), note: "check the deploy" })) }, { events: answer("Reminder set.") });
  await say(w, chat, "check the deploy in an hour");
  await w.settled(chat, 2);
  // The reminder comes due: the first silent end goes back with what is missing, the second ends the run.
  w.replyAs(agent, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const before = (await w.specs(agent)).length;
  w.clock.offsetMs = 3_601_000;
  await w.core.pass();
  await w.settled(chat, 3);
  const after = (await w.specs(agent)).slice(before);
  expect(after).toHaveLength(2);
  expect(after[1]?.prompt).toContain("nothing armed to wake you");
  // The owner's "thanks" needs no answer: one silent end, no second turn.
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const thanked = (await w.specs(agent)).length;
  await say(w, chat, "thanks");
  await w.settled(chat, 4);
  expect((await w.specs(agent)).length - thanked).toBe(1);
}, 20_000);

test("a task filed with a priority has it from the start, and an unknown priority files nothing", async () => {
  w = await fresh();
  const agent = await w.agent("filer");
  w.replyAs(
    agent,
    { events: calls(call("c1", "core__task_create", { title: "pay the invoice", assignee: "owner", priority: "high" }), call("c2", "core__task_create", { title: "plain", assignee: "owner" })) },
    { events: calls(call("c3", "core__task_create", { title: "odd", assignee: "owner", priority: "critical" })) },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "file things" });
  await w.settled(task);
  expect(await w.q("select title, priority from core.tasks where parent_id = $1 order by number", [task])).toEqual([
    { title: "pay the invoice", priority: "high" },
    { title: "plain", priority: "none" },
  ]);
  expect(outputs(w).at(-1)).toStartWith("error:");
  // The plan write the Board uses records it, so the task's history shows where it came from.
  expect((await w.q("select 1 from events.log where kind = 'task.planned'")).length).toBe(1);
});

test("an ask with choices carries them as the Board's form, one line that can't close the comment", async () => {
  w = await fresh();
  const agent = await w.agent("asker");
  const questions = [{ question: "Which vendor?", options: ["Acme --> best", "Globex"] }];
  w.replyAs(agent, { events: calls(call("a1", "core__ask", { question: "Which vendor?", questions })) });
  const other = await w.agent("other");
  // An agent filed it with no parent open: the question falls through to the owner as a notice.
  const task = await w.task(agent, { title: "Pick", by: { kind: "agent", agent: other, attempt: AttemptId.parse("a0") } });
  await until("the ask", async () => (await w?.q("select status from core.tasks where id = $1", [task]))?.[0]?.status === "waiting_owner" || undefined);
  const body = (await w.comments(task)).find((c) => c.author.kind === "agent")?.body ?? "";
  const m = /^Which vendor\?\n<!-- aidenhq-questions:(\[[^\n]*?\]) -->$/.exec(body);
  expect(m?.[1] && JSON.parse(m[1])).toEqual(questions);
  expect(body.match(/-->/g)?.length).toBe(1);
});

// Real gap: a box's ask goes through askAndWait (task-tools.ts), whose notice carries the form marker in its text and no one-tap
// `questions`; the owned loop's ask used askNotice (work/attempt.ts), which strips the marker and offers the options as answers.
test("an ask with choices tells the owner's channels the question without the form marker, and its options as answers", async () => {
  w = await fresh();
  const agent = await w.agent("asker");
  const questions = [{ question: "Which vendor?", options: ["Acme --> best", "Globex"] }];
  w.replyAs(agent, { events: calls(call("a1", "core__ask", { question: "Which vendor?", questions })) });
  const other = await w.agent("other");
  const task = await w.task(agent, { title: "Pick", by: { kind: "agent", agent: other, attempt: AttemptId.parse("a0") } });
  await until("the ask", async () => (await w?.q("select status from core.tasks where id = $1", [task]))?.[0]?.status === "waiting_owner" || undefined);
  const told = (await w.events("notice.owner")).map((e) => e.body as { text: string; questions?: string[] });
  expect(told.at(-1)).toMatchObject({ kind: "decision", text: "Which vendor?", questions: ["Acme --> best", "Globex"] });
});

test("an agent's notices about one task stop at five until the owner writes there; a decision always goes", async () => {
  w = await fresh();
  const agent = await w.agent("noisy");
  const notice = (n: number, kind: string) => call(`n${n}`, "core__notify", { kind, text: `Update ${n}` });
  w.replyAs(
    agent,
    { events: calls(...[1, 2, 3, 4, 5, 6].map((n) => notice(n, "info")), notice(7, "decision")) },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "loop" });
  await w.settled(task);
  const told = async () => (await w!.events("notice.owner")).map((e) => (e.body as { text: string }).text);
  expect(await told()).toEqual(["Update 1", "Update 2", "Update 3", "Update 4", "Update 5", "Update 7"]);
  const sent = outputs(w, agent);
  expect(sent.slice(0, 5).every((o) => o.includes("queued"))).toBe(true);
  expect(sent[5]).toStartWith("error: notify_limit: Limit reached: 5 messages about this task");
  expect(sent[6]).toContain("queued");

  // The owner writes on the task: the count starts again.
  w.replyAs(agent, { events: calls(notice(8, "info")) }, { events: answer("NO_REPLY") });
  await say(w, task, "Got it.");
  await until("the next notice", async () => ((await told()).includes("Update 8") ? true : undefined));
});

test("notify carries legacy's questions, detail and one-tap actions, about this task or another of the agent's own", async () => {
  w = await fresh();
  const agent = await w.agent("chaser");
  const other = await w.task(agent, { title: "my other part" });
  await w.settled(other);
  const otherNumber = Number((await w.q("select number from core.tasks where id = $1", [other]))[0]?.["number"]);
  const foreign = await w.task(await w.agent("someone"), { title: "not mine" });
  await w.settled(foreign);
  const foreignNumber = Number((await w.q("select number from core.tasks where id = $1", [foreign]))[0]?.["number"]);
  const questions = [{ question: "Send this chaser?", options: ["Send", "Dismiss"] }];
  w.replyAs(
    agent,
    {
      events: calls(
        call("q1", "core__notify", { kind: "info", text: "Chase draft ready: Bo, the contract", detail: "Hi Bo,\nany news on the contract?", questions, task: otherNumber }),
        call("q2", "core__notify", { kind: "report", text: "Weekly numbers are in.", actions: ["Show me", "Later"] }),
        call("q3", "core__notify", { kind: "info", text: "Two questions", questions: [{ question: "Which day?", options: ["Mon", "Tue"] }, { question: "Which rooms?", options: ["A", "B"], multi: true }] }),
        call("q4", "core__notify", { kind: "info", text: "About someone else's task", task: foreignNumber }),
        // The list of labels this tool took before is still one-tap answers.
        call("q5", "core__notify", { kind: "decision", text: "Ship it?", questions: ["Yes", "No"] }),
        // A decision is never cut: one over the limit is refused for the agent to shorten.
        call("q6", "core__notify", { kind: "decision", text: "x".repeat(2_500), detail: "y".repeat(1_900), questions }),
      ),
    },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "chase" });
  await w.settled(task);
  const told = (await w.events("notice.owner")).map((e) => ({ task: e["task_id"], body: e["body"] as { kind: string; text: string; questions?: string[] } }));
  // Any message with questions is a decision: the detail quoted, the questions spelled out, one single-choice question's options one-tap.
  expect(told[0]?.task).toBe(other);
  expect(told[0]?.body).toMatchObject({ kind: "decision", text: "Chase draft ready: Bo, the contract\n\n> Hi Bo,\n> any news on the contract?\n\n**1. Send this chaser?**\n- a) Send (recommended)\n- b) Dismiss", questions: ["Send", "Dismiss"] });
  // Actions are the one-tap answers.
  expect(told[1]?.body).toMatchObject({ kind: "report", text: "Weekly numbers are in.", questions: ["Show me", "Later"] });
  // Several questions are spelled out, with no taps.
  expect(told[2]?.body.questions).toBeUndefined();
  expect(told[2]?.body.text).toContain("**2. Which rooms?** (pick any)");
  expect(told[3]?.body).toMatchObject({ kind: "decision", text: "Ship it?", questions: ["Yes", "No"] });
  expect(told).toHaveLength(4);
  const out = outputs(w, agent);
  expect(out[3]).toStartWith("error: not_your_task");
  expect(out[5]).toStartWith("error: too_long");
  // An info notice with one-tap answers asks something: it goes now, not in the digest.
  expect(out[1]).toContain("owner's channels");
});

test("an operator-marked comment is not the owner writing: it never reopens the notice brake", async () => {
  w = await fresh();
  const agent = await w.agent("noisy2");
  const notice = (n: number) => call(`m${n}`, "core__notify", { kind: "info", text: `Update ${n}` });
  w.replyAs(agent, { events: calls(...[1, 2, 3, 4, 5].map(notice)) }, { events: answer("NO_REPLY") });
  const task = await w.task(agent, { title: "loop" });
  await w.settled(task);
  const told = async () => (await w!.events("notice.owner")).map((e) => (e.body as { text: string }).text);
  expect(await told()).toHaveLength(5);
  w.replyAs(agent, { events: calls(notice(6)) }, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, task, { body: "Status?", by: w!.owner, operator: true }));
  await w.settled(task, 2);
  expect(await told()).toHaveLength(5);
  w.replyAs(agent, { events: calls(notice(7)) }, { events: answer("NO_REPLY") });
  await say(w, task, "Got it.");
  await until("the notice after the owner's own word", async () => ((await told()).includes("Update 7") ? true : undefined));
});

test("an agent lists a task's attachments and reads a text one, and a binary one is refused", async () => {
  w = await fresh();
  const agent = await w.agent("reader");
  const filed = await w.task(agent, { title: "has files" });
  await w.settled(filed);
  const number = Number((await w.q("select number from core.tasks where id = $1", [filed]))[0]?.number);
  const put = (name: string, mime: string, bytes: Buffer) => w?.q("insert into core.attachments (workspace_id, task_id, name, mime, bytes, sha256) values ($1, $2, $3, $4, $5, 'x')", [w.ws, filed, name, mime, bytes]);
  await put("notes.md", "text/markdown", Buffer.from("the plan: ship it"));
  await put("photo.png", "image/png", Buffer.from([137, 80, 78, 71]));
  await put("utf16.txt", "text/plain", Buffer.from("hi", "utf16le"));
  await put("emoji.txt", "text/plain", Buffer.from("😀😀"));
  await put("long.txt", "text/plain", Buffer.from(`${"a".repeat(8_000)}${"b".repeat(500)}`));
  const asker = await w.task(agent, { title: "read them" });
  w.replyAs(
    agent,
    { events: calls(call("c1", "core__task_attachment", { task: number }), call("c2", "core__task_attachment", { task: number, file: "notes.md" }), call("c3", "core__task_attachment", { task: number, file: "photo.png" }), call("c4", "core__task_attachment", { task: number, file: "gone.txt" }), call("c5", "core__task_attachment", { task: number, file: "long.txt" }), call("c6", "core__task_attachment", { task: number, file: "long.txt", from: 8_000 }), call("c7", "core__task_attachment", { task: number, file: "emoji.txt", from: 1 }), call("c8", "core__task_attachment", { task: number, file: "utf16.txt" })) },
    { events: answer("NO_REPLY") },
  );
  await w.settled(asker);
  const out = outputs(w);
  expect(out[0]).toContain("notes.md (text/markdown, 17 bytes");
  expect(out[0]).toContain("photo.png (image/png, 4 bytes");
  expect(out[1]).toContain("the plan: ship it");
  // Errors name no attachment: its name and type are the uploader's words, carried only by the fenced list.
  expect(out[2]).toStartWith("error: not_text");
  expect(out[2]).not.toContain("photo");
  expect(out[3]).toStartWith("error: unknown_file");
  // A long file comes in pages, each saying where the next starts.
  expect(out[4]).toContain("…more: call again with from=8000");
  expect(out[5]).toContain("b".repeat(500));
  expect(out[5]).not.toContain("…more");
  // An offset inside a character is refused, never cut into one.
  expect(out[6]).toStartWith("error: bad_offset");
  // Text with NUL bytes (a UTF-16 file) is refused, not journaled.
  expect(out[7]).toStartWith("error: not_text");
});

test("task_get reads one comment in full by its id, and every comment since an instant, oldest first", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "maintainer");
  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'task_get')", [w.ws, agent]);
  const t = await w.tx((x) => createTask(x, { title: "long thread", assignee: { user: w!.ownerId }, by: w!.owner, authority: "owner" }));
  const long = `start ${"x".repeat(3_000)} end-of-long`;
  for (const body of [long, "after one", "after two"]) await say(w, t, body);
  const [row] = await w.q("select id, at from core.comments where workspace_id = $1 and body = $2", [w.ws, long]);
  const at = row?.["at"];
  if (!(at instanceof Date)) throw new Error("no comment");
  const [num] = await w.q("select number from core.tasks where id = $1", [t]);
  const n = Number(num?.["number"]);
  w.replyAs(agent, { events: calls(call("g1", "core__task_get", { task: n, comment: String(row?.["id"]) }), call("g2", "core__task_get", { task: n, since: new Date(at.getTime() - 1).toISOString() }), call("g3", "core__task_get", { task: n })) }, { events: answer("Read.") });
  const before = w.calls(agent).length;
  await say(w, chat, "read the long thread");
  await w.settled(chat, 2);
  const out = outputs(w, agent, before);
  expect(out[0]).toContain("end-of-long");
  expect(out[1]).toContain("start ");
  expect(out[1]).not.toContain("end-of-long");
  expect(out[1]?.indexOf("start ")).toBeLessThan(out[1]?.indexOf("after two") ?? -1);
  expect(out[2]).not.toContain("end-of-long");
  // The since read ends with where a later check reads on from; reading on from there finds nothing new yet.
  const after = /with after ([0-9a-f-]{36})/.exec(out[1] ?? "")?.[1];
  expect(after).toBeDefined();
  w.replyAs(agent, { events: calls(call("g4", "core__task_get", { task: n, after }), call("g5", "core__task_get", { task: n, comment: String(row?.["id"]), offset: 3_000 }), call("g6", "core__task_get", { task: n, after: "00000000-0000-4000-8000-000000000000" })) }, { events: answer("Read.") });
  const next = w.calls(agent).length;
  await say(w, chat, "read on");
  await w.settled(chat, 3);
  const more = outputs(w, agent, next);
  expect(more[0]).not.toContain("after two");
  expect(more[1]).toContain("end-of-long");
  expect(more[1]).not.toContain("start ");
  expect(more[2]).toContain("unknown_comment");
});

test("task_get shows a task's latest runs: a silent run that ran, and one that failed with why", async () => {
  w = await fresh();
  const { agent, chat } = await chatAgent(w, "steward");
  const worker = await w.agent("worker");
  // A wake that posts nothing: its run still shows.
  w.replyAs(worker, { events: answer("NO_REPLY") });
  const task = await w.task(worker, { title: "Watch the deploy" });
  await w.settled(task);
  expect(await w.comments(task)).toEqual([]);
  await w.q("update core.attempts set state = 'failed', why = 'stopped for making no progress', started_at = started_at - interval '1 hour', ended_at = ended_at - interval '1 hour' where task_id = $1", [task]);
  w.replyAs(worker, { events: answer("NO_REPLY") });
  await w.tx((x) => comment(x, task, { body: "check again", by: w!.owner }));
  await w.settled(task, 2);
  const [num] = await w.q("select number from core.tasks where id = $1", [task]);
  w.replyAs(agent, { events: calls(call("r1", "core__task_get", { task: Number(num?.["number"]) })) }, { events: answer("Read.") });
  const before = w.calls(agent).length;
  await say(w, chat, "did the wake run?");
  await w.settled(chat, 2);
  const [out] = outputs(w, agent, before);
  const lines = (out ?? "").split("\n").filter((l) => l.startsWith("- "));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/^- \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ to \d{4}-.*Z by worker: done$/);
  expect(lines[1]).toEndWith("by worker: failed (stopped for making no progress)");
});

test("task_create is idempotent per marker: a task carrying it (or a related marker) comes back, a closed one only with dedupe_closed", async () => {
  w = await fresh();
  const agent = await w.agent("filer");
  const other = await w.agent("other");
  w.replyAs(other, ...Array.from({ length: 4 }, () => ({ events: answer("NO_REPLY") })));
  const make = (extra: Record<string, unknown>) => ({ title: "Reply to Sam", body: "Sam asked.", assignee: { agent: "other" }, ...extra });
  w.replyAs(
    agent,
    { events: calls(call("c1", "core__task_create", make({ marker: "source:slack:C1:1.0", labels: ["needs-response"] }))) },
    { events: calls(call("c2", "core__task_create", make({ marker: "source:slack:C1:1.0" })), call("c3", "core__task_create", make({ marker: "source:slack:C1:2.0", related_markers: ["source:slack:C1:1.0"] }))) },
    // `markers` alone only tag a task: a recurring report's next period is a new task.
    { events: calls(call("c4", "core__task_create", make({ markers: ["source:slack:C1:1.0"] }))) },
    { events: answer("NO_REPLY") },
  );
  const t = await w.task(agent, { title: "scan" });
  await w.settled(t);
  const kids = await childrenOf(w, t);
  expect(kids).toHaveLength(2);
  const first = kids[0];
  const out = outputs(w, agent);
  expect(out.filter((o) => o.startsWith(`deduplicated: task #${String(first?.number)} `))).toHaveLength(2);
  // The related marker's match recorded this call's marker on the task the filer made; its labels came with it.
  expect((await w.q("select marker from core.task_markers where task_id = $1 order by marker", [first?.id])).map((r) => r.marker)).toEqual(["source:slack:C1:1.0", "source:slack:C1:2.0"]);
  expect((await w.q("select labels from core.tasks where id = $1", [first?.id]))[0]?.labels).toEqual(["needs-response"]);
  // Closed: with dedupe_closed the closed task comes back; without it a new task is filed.
  // The assignee's runs on the filed tasks finish first: one finishing later wakes the filer on `t` and takes the replies scripted next.
  const w1 = w;
  await until("no run in flight", async () => (await w1.q("select 1 from core.attempts where state = 'running'")).length === 0 || undefined);
  await w.q("update core.tasks set status = 'done' where id = any($1)", [kids.map((k) => k.id)]);
  w.replyAs(agent, { events: calls(call("d1", "core__task_create", make({ marker: "source:slack:C1:1.0", dedupe_closed: true }))) }, { events: calls(call("d2", "core__task_create", make({ marker: "source:slack:C1:1.0" }))) }, { events: answer("NO_REPLY") });
  const t2 = await w.task(agent, { title: "scan again" });
  await w.settled(t2);
  const later = outputs(w, agent, 4);
  // The newest task carrying the marker comes back (the one `markers` filed).
  expect(later[0]).toStartWith(`deduplicated: task #${String(kids[1]?.number)} (done)`);
  expect(later[1]).toStartWith("created task #");
  expect(await childrenOf(w, t2)).toHaveLength(1);
});

test("task_create takes an assignee by key or display name, goes to the owner without one, and refuses an unclear name", async () => {
  w = await fresh();
  const agent = await w.agent("filer");
  const other = await w.agent("other");
  await w.q("update core.agents set name = 'Olive Other' where id = $1", [other]);
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "by name", body: "x", assignee: " olive OTHER " }), call("c2", "core__task_create", { title: "no assignee", body: "x" }), call("c3", "core__task_create", { title: "bad", body: "x", assignee: "nobody" })) }, { events: answer("NO_REPLY") });
  w.replyAs(other, { events: answer("NO_REPLY") });
  const t = await w.task(agent, { title: "filer" });
  await w.settled(t);
  const kids = await childrenOf(w, t);
  expect(kids.map((k) => [k.assignee_agent_id, k.assignee_user_id])).toEqual([[other, null], [null, w.ownerId]]);
  expect(w.calls(agent).some((c) => c.text.startsWith('error: unknown_agent: "nobody" is not an agent here'))).toBe(true);
});

test("a fact whose words name a task ends with it, a stored one by migration, and a rewrite counts the lines that remain", async () => {
  w = await fresh();
  const l = w;
  const agent = await l.agent("a");
  l.replyAs(agent, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  const open = await l.task(agent, { title: "open" });
  const closed = await l.task(agent, { title: "closed" });
  await l.settled(open);
  await l.settled(closed);
  await l.tx((x) => close(x, closed, "done", l.owner ?? external));
  const [o, c] = await Promise.all([open, closed].map(async (t) => Number((await l.q("select number from core.tasks where id = $1", [t]))[0]?.number)));
  const at = new Date(Date.now() + l.clock.offsetMs);
  let k = 0;
  const key = () => ({ attempt: `x${k}`, effectKey: `k${k++}`, item: "item", now: at });
  const factsNow = async () => {
    const m = await l.tx((x) => read(x.tx, l.ws, agent, at));
    if ("kind" in m) throw new Error(m.why);
    return m;
  };

  // Stored before the end column: the migration ends each with the task its words name; a source alone never ends a lesson.
  const old = (fact: string, src: string) => l.q("insert into core.memory (workspace_id, agent_id, fact, src, day) values ($1, $2, $3, $4, '2026-11-01')", [l.ws, agent, fact, src]);
  await old(`Tool quirk seen on #${c}.`, "https://x.test/a");
  await old("A quirk with a closed source.", `WOR-${c}`);
  await old("A state tied to an open source.", `#${o}`);
  await old("Nothing names a task here.", "https://x.test/b");
  await l.q(await Bun.file(join(import.meta.dir, "../../migrations/202612091200_memory_task_ends.sql")).text());
  expect((await factsNow()).facts.map((f) => [f.fact, f.ends])).toEqual([["A quirk with a closed source.", "never"], ["A state tied to an open source.", "never"], ["Nothing names a task here.", "never"]]);

  // New facts: `never` plus a named task ends with it (every form), a closed one is refused, a source alone never ends a lesson.
  const noted = (fact: string, src = `#${o}`) => l.tx((x) => note(x.tx, l.ws, agent, { fact, src, day: "2026-12-09", ends: "never" }, key()));
  expect(await noted(`Merges wait for the fix in T-${o}.`)).toEqual({ ok: true });
  expect(await noted(`The hold from WOR-${c} is over.`)).toMatchObject({ code: "bad_ends" });
  expect(await noted(`See AidenHQ#${c} and https://x.test/issues/#${c} for the cause.`)).toEqual({ ok: true });
  expect(await noted("A lesson about a tool.", `#${c}`)).toEqual({ ok: true });
  expect((await factsNow()).facts.map((f) => [f.fact, f.ends])).toEqual([
    ["A quirk with a closed source.", "never"],
    ["A state tied to an open source.", "never"],
    ["Nothing names a task here.", "never"],
    [`Merges wait for the fix in T-${o}.`, `#${o}`],
    [`See AidenHQ#${c} and https://x.test/issues/#${c} for the cause.`, "never"],
    ["A lesson about a tool.", "never"],
  ]);

  // The open ones end when their task closes.
  await l.tx((x) => close(x, open, "done", l.owner ?? external));
  const done = await factsNow();
  expect(done.facts.map((f) => f.fact)).toEqual(["A quirk with a closed source.", "A state tied to an open source.", "Nothing names a task here.", `See AidenHQ#${c} and https://x.test/issues/#${c} for the cause.`, "A lesson about a tool."]);

  // A rewrite that rewords every line reports the lines that remain, not the lines it changed.
  const reworded = done.facts.map((f) => ({ ...f, fact: `${f.fact} (reworded)` }));
  expect(await l.tx((x) => rewrite(x.tx, l.ws, agent, { facts: reworded, digest: done.digest }, key()))).toMatchObject({ ok: true, lines: 5, before: 5 });
});

test("task_comment with `note` is a line for the record: a scheduled run's note on its own task wakes no one, a plain comment does", async () => {
  w = await fresh();
  const agent = await w.agent("steward");
  const numberOf = async (id: string) => Number((await w?.q("select number from core.tasks where id = $1", [id]))?.[0]?.number);
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const log = await w.task(agent, { title: "log" });
  await w.settled(log);
  const n = await numberOf(log);
  const runs = async () => (await w?.attempts(log))?.length ?? 0;
  expect(await runs()).toBe(1);
  w.replyAs(agent, { events: calls(call("c1", "core__task_comment", { task: n, body: "log · 02:47Z · nothing new", note: true })) }, { events: answer("NO_REPLY") });
  const first = await w.task(agent, { title: "check", by: { kind: "schedule", schedule: "s1" } });
  await w.settled(first);
  expect(outputs(w).join("\n")).toContain("noted: it wakes no one");
  await w.core.pass();
  expect(await runs()).toBe(1);
  expect((await w.comments(log)).map((c) => c.body)).toContain("log · 02:47Z · nothing new");
  w.replyAs(agent, { events: calls(call("c1", "core__task_comment", { task: n, body: "something moved" })) }, { events: answer("NO_REPLY") });
  w.replyAs(agent, { events: answer("NO_REPLY") });
  const second = await w.task(agent, { title: "check", by: { kind: "schedule", schedule: "s1" } });
  await w.settled(second);
  await w.settled(log, 2);
  expect(await runs()).toBe(2);
}, 20_000);
