import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { TaskId } from "../../src/kinds/index.ts";
import { filingGate, type CodeHost } from "../../src/sandbox/index.ts";
import { search } from "../../src/search/index.ts";
import { forget, note, PROMPT_MEMORY, read, view } from "../../src/memory/index.ts";
import { close, createTask } from "../../src/work/index.ts";
import { external } from "../fixture.ts";
import { answer, calls, loopWorld, type LoopWorld } from "../loop-world.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";
import { channelChat } from "../chat-fixture.ts";

import { settle, call, outputs, launched, childrenOf, chatAgent, say } from "../fixtures/core-tools.ts";
// The core tools on the loop: tasks, reports, reminders, memory, skills, the advisor, fan-out and recipe scope.

// One world serves every test that wants the default (a test names its own agents and tasks; the core's tables go back to how the
// world booted before each); a test with its own wiring boots its own, closed after it.
let w: LoopWorld | undefined;
let own: LoopWorld | undefined;
const fresh = sharedWorld(() => loopWorld(), async (l) => l.forget(), { settle });
const alone = async (o: Parameters<typeof loopWorld>[0]) => (own = w = await loopWorld(o));
afterEach(async () => {
  await own?.close();
  own = undefined;
  w = undefined;
});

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

test("a reminder on a closed task is dropped with the close, and never fires", async () => {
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

test("`replaces` corrects one fact in place: it keeps its date, and only text that changed is tombstoned", async () => {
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
  const noted = (fact: string, ends: string, o: { day?: string; replaces?: string; src?: string } = {}) =>
    l.tx((x) => note(x.tx, l.ws, agent, { fact, src: o.src ?? "#1", day: o.day ?? "2026-12-06", ends, replaces: o.replaces }, key(now)));
  const rows = () => l.q("select fact, src, to_char(day, 'YYYY-MM-DD') as day, ends_at, ends_task, forgotten_at is not null as gone from core.memory where workspace_id = $1 and agent_id = $2 order by at, id", [l.ws, agent]);
  const marks = async () => Number((await l.q("select count(*)::int as n from core.memory_tombstones where workspace_id = $1 and agent_id = $2", [l.ws, agent]))[0]?.n);
  expect(await noted("Merges wait for the hold.", `#${h}`)).toEqual({ ok: true });
  expect(await noted("A lesson on the hold.", "never")).toEqual({ ok: true });
  // Unchanged text with a corrected end and source: one live row, its date kept, nothing tombstoned.
  expect(await noted("Merges wait for the hold.", "never", { day: "2026-12-20", replaces: "Merges wait for the hold.", src: "#2" })).toEqual({ ok: true });
  expect(await rows()).toEqual([
    { fact: "A lesson on the hold.", src: "#1", day: "2026-12-06", ends_at: null, ends_task: null, gone: false },
    { fact: "Merges wait for the hold.", src: "#2", day: "2026-12-06", ends_at: null, ends_task: null, gone: false },
  ]);
  expect(await marks()).toBe(0);
  // A corrected end is checked like a note's; a quote that matches several or none changes nothing.
  expect(await noted("Merges wait for the hold.", `#${d}`, { replaces: "Merges wait" })).toMatchObject({ code: "bad_ends" });
  expect(await noted("Something new.", "never", { replaces: "the hold" })).toMatchObject({ code: "ambiguous" });
  expect(await noted("Something new.", "never", { replaces: "nothing like it" })).toMatchObject({ code: "not_found" });
  // Its text may not become another live fact's.
  expect(await noted("A lesson on the hold.", "never", { replaces: "Merges wait" })).toMatchObject({ code: "duplicate" });
  // Changed text: the old text is tombstoned, the new one keeps the original date.
  expect(await noted("Merges wait for the review hold.", "never", { day: "2026-12-20", replaces: "Merges wait for the hold." })).toEqual({ ok: true });
  const m = await l.tx((x) => read(x.tx, l.ws, agent, now));
  if ("kind" in m) throw new Error(m.why);
  expect(m.facts.map((f) => [f.fact, f.date])).toEqual([["A lesson on the hold.", "2026-12-06"], ["Merges wait for the review hold.", "2026-12-06"]]);
  expect(await marks()).toBe(1);
  expect(await noted("Merges wait for the hold.", "never")).toMatchObject({ code: "forgotten" });
  // A short fact is corrected by quoting it whole; a short quote of part of a fact is refused.
  expect(await noted("Ok.", "never")).toEqual({ ok: true });
  expect(await noted("Ok.", "never", { replaces: "ok", src: "#3" })).toEqual({ ok: true });
  expect(await noted("Something new.", "never", { replaces: "Me" })).toMatchObject({ code: "bad_fact" });
});

test("memory has no storage ceiling: every note is kept and read, and the context shows the newest that fit", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const ws = w.ws;
  let n = 0;
  const key = (now: Date) => ({ attempt: `x${n}`, effectKey: `k${n++}`, item: "item", now });
  const now = new Date("2026-12-06T12:00:00Z");
  const noted = (fact: string) => w?.tx((x) => note(x.tx, ws, agent, { fact, src: "WOR-1", day: "2026-12-06", ends: "never" }, key(now)));
  const all = Array.from({ length: 30 }, (_, i) => `Fact number ${i}: ${"detail ".repeat(50)}`);
  for (const f of all) expect(await noted(f)).toEqual({ ok: true });
  const m = await w.tx((x) => read(x.tx, ws, agent, now));
  if ("kind" in m) throw new Error(m.why);
  expect(m.size).toBeGreaterThan(10_000);
  // Paged, every fact comes back once; a page past the first names the first page's digest.
  const pages: string[] = [];
  let from: number | undefined = 0;
  let digest: string | undefined;
  while (from !== undefined) {
    const at: number = from;
    const p = await w.tx((x) => read(x.tx, ws, agent, now, { from: at, ...(digest ? { digest } : {}), page: 2_000 }));
    if ("kind" in p) throw new Error(p.why);
    digest ??= p.digest;
    pages.push(...p.facts.map((f) => f.fact));
    from = p.next;
  }
  expect(pages).toEqual(all.map((f) => f.trim()));
  // An offset with no digest is a fresh read of the current memory, not a stale continuation.
  const freshPage = await w.tx((x) => read(x.tx, ws, agent, now, { from: 1, page: 2_000 }));
  if ("kind" in freshPage) throw new Error(freshPage.why);
  expect(freshPage.facts[0]?.fact).toBe(all[1]?.trim());
  expect(freshPage.digest).toBe(m.digest);
  // A supplied digest that does not match the current memory is still refused.
  expect(await w.tx((x) => read(x.tx, ws, agent, now, { from: 1, digest: "other", page: 2_000 }))).toMatchObject({ code: "memory_changed" });
  // The context's view: newest first, whole lines within PROMPT_MEMORY, then one line counting the rest.
  const block = await w.tx((x) => view(x.tx, ws, agent, now));
  expect(block.length).toBeLessThanOrEqual(PROMPT_MEMORY);
  const shown = block.split("\n");
  const more = shown.pop() ?? "";
  expect(shown[0]).toContain("Fact number 29:");
  expect(more).toBe(`(${30 - shown.length} older facts not shown: memory_read lists them all.)`);
  // A memory that fits whole is shown whole, with no count line, however short its oldest fact.
  const other = await w.agent("b");
  // "Ok." then eight lines of 507 characters: 4,086 in all, too little room left for a count line before the last.
  for (const fact of ["Ok.", ...Array.from({ length: 8 }, (_, i) => `${i}${"x".repeat(478)}`)]) expect(await w.tx((x) => note(x.tx, ws, other, { fact, src: "WOR-1", day: "2026-12-06", ends: "never" }, key(now)))).toEqual({ ok: true });
  const whole = await w.tx((x) => view(x.tx, ws, other, now));
  expect(whole.split("\n").at(-1)).toContain(") Ok.");
  expect(whole).not.toContain("older fact");
  // Nothing is forgotten by the cut; a merge is a new note and a forget, and the forgotten fact stays forgotten.
  expect(Number((await w.q("select count(*)::int as n from core.memory where workspace_id = $1 and agent_id = $2 and forgotten_at is null", [ws, agent]))[0]?.n)).toBe(30);
  expect(await noted("Facts 0 and 1 were the same detail.")).toEqual({ ok: true });
  for (const q of ["Fact number 0:", "Fact number 1:"]) expect(await w.tx((x) => forget(x.tx, ws, agent, q, key(now)))).toEqual({ ok: true, forgotten: 1 });
  expect(await noted(String(all[0]))).toMatchObject({ code: "forgotten" });
});
test("memory takes the shapes a model naturally sends", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const ws = w.ws;
  let n = 0;
  const key = (now: Date) => ({ attempt: `x${n}`, effectKey: `k${n++}`, item: "item", now });
  const now = new Date("2026-12-06T12:00:00Z");
  const noted = (fact: string, ends: string, src = "WOR-1") => w?.tx((x) => note(x.tx, ws, agent, { fact, src, day: "2026-12-06", ends }, key(now)));
  // `ends` as memory shows it, or in another case or zone-less; sources listed together; a task number or AidenHQ: is no heading or fence.
  expect(await noted("One.", "Never")).toEqual({ ok: true });
  expect(await noted("Two.", "2026-12-20T09:00")).toEqual({ ok: true });
  expect(await noted("Three.", "never", "#12, #13")).toEqual({ ok: true });
  expect(await noted("#12 lifts the hold on merges.", "never")).toEqual({ ok: true });
  expect(await noted("AidenHQ: merges wait for review.", "never")).toEqual({ ok: true });
  expect(await noted("Url.", "never", "https://x.test/r?a=1,2;b https://x.test/c;https://x.test/d")).toEqual({ ok: true });
  expect(await noted("Four.", "never", "not a source")).toMatchObject({ code: "bad_source" });
  expect(await noted("# Heading", "never")).toMatchObject({ code: "refused" });
  const m = await w.tx((x) => read(x.tx, ws, agent, now));
  if ("kind" in m) throw new Error(m.why);
  expect(m.facts.find((f) => f.fact === "Two.")?.ends).toBe("2026-12-20T09:00Z");
  expect(m.facts.find((f) => f.fact === "Three.")?.src).toBe("#12, #13");
  expect(m.facts.find((f) => f.fact === "Url.")?.src).toBe("https://x.test/r?a=1,2;b, https://x.test/c, https://x.test/d");
  // A correction passes a note's checks.
  expect(await w.tx((x) => note(x.tx, ws, agent, { fact: "y".repeat(501), src: "WOR-1", day: "2026-12-06", ends: "never", replaces: "One." }, key(now)))).toMatchObject({ code: "bad_fact" });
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
  w = await alone({ filing: async (_from, text) => (asked.push(text), text.includes("off/repo") ? { off: ["off/repo"], words: "Security fix PRs are off for off/repo", productOnly: false } : undefined) });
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
  expect(outputs(w).join("\n")).toContain("Nothing was filed: leave `assignee` out, so one task goes to the owner's board for the finding.");
  expect(outputs(w).join("\n")).toContain("deduplicated");
  expect(asked.length).toBe(5);
});

test("task_create routes a security finding on the product repo upstream, keeping the owner board for other and mixed off repos", async () => {
  let booted: LoopWorld | undefined;
  const reachable = new Set(["aiden-hq/aidenhq", "off/repo", "local/demo"]);
  const codeHost: CodeHost = {
    defaultBranch: async () => "main",
    token: async () => ({ token: "", expiresAt: new Date(8.64e15) }),
    remote: (repo) => repo,
    openPulls: async () => [],
    as: async () => ({ token: "", as: "anonymous" }),
    reachable: async (repo) => reachable.has(repo.toLowerCase()),
    visibility: async () => "not-public",
  };
  const product = "Aiden-HQ/AidenHQ";
  w = await alone({
    filing: (from, text) =>
      filingGate({
        store: booted!.core.store,
        // maintainer_repos empty: the product repo is unlisted and its org is not an agents org; local/demo's setting is off.
        named: { codeHost, listed: () => true, agentsOrgs: () => ["local"], holderTools: () => ["security.finding_verdict"], securityPrs: (repo) => (repo === "local/demo" ? false : undefined), productRepo: () => product },
      })(from, text),
  });
  booted = w;
  const filer = await w.agent("filer");
  await w.agent("other");
  await w.tool(filer, "security", "finding_verdict");
  w.replyAs(filer, { events: answer("NO_REPLY") });
  const first = await w.task(filer, { title: "security root" });
  await w.settled(first);
  w.replyAs(filer, { events: calls(
    call("p1", "core__task_create", { title: "Report a finding", body: "Fix aiden-hq/aidenhq", assignee: { agent: "other" } }),
    call("p2", "core__task_create", { title: "Report a finding", body: "Fix off/repo", assignee: { agent: "other" } }),
    call("p3", "core__task_create", { title: "Report a finding", body: "Fix Aiden-HQ/AidenHQ and off/repo", assignee: { agent: "other" } }),
    call("p4", "core__task_create", { title: "Report a finding", body: "Fix Aiden-HQ/AidenHQ" }),
  ) }, { events: answer("NO_REPLY") });
  const second = await w.task(filer, { title: "filing" });
  await w.settled(second);
  const said = w.calls(filer).filter((c) => c.name === "core__task_create").map((c) => c.text);
  expect(said).toHaveLength(4);
  // The product repo alone: a published advisory goes upstream, an unpatched product vulnerability stays private, and an
  // agent holding neither GitHub tool is given the owner-board fallback; its gated agent fix task is still refused.
  expect(said[0]).toContain("Security fix PRs are off for aiden-hq/aidenhq");
  expect(said[0]).toContain("For that repository, hand a published advisory upstream instead, with no branch or PR: comment on an open tracker issue with github_issue_comment or file it with github_product_issue; report an unpatched vulnerability in the product's own code, or a non-public or exploit-sensitive detail, privately to the owner (SECURITY.md)");
  expect(said[0]).toContain("without github_product_issue or github_issue_comment, leave `assignee` out of `task_create` so one task goes to the owner's board to hand the finding upstream");
  expect(said[0]).toContain("Nothing was filed: hand a published advisory upstream: file it with `github_product_issue` or comment on an open tracker issue with `github_issue_comment`; report an unpatched vulnerability in the product's own code, or a non-public or exploit-sensitive detail, privately to the owner (SECURITY.md).");
  expect(said[0]).toContain("Without either GitHub tool, leave `assignee` out so one task goes to the owner's board to hand it upstream.");
  expect(said[0]).toContain("If the work also changes another repository, file that part as its own task without naming these repositories.");
  expect(said[0]).not.toContain("Nothing was filed: leave `assignee` out, so one task goes to the owner's board for the finding.");
  // A non-product repo keeps the private-owner route and the owner's board.
  expect(said[1]).toContain("For that repository, report the verified finding to the owner privately instead, with no GitHub issue, comment, branch or PR");
  expect(said[1]).toContain("Nothing was filed: leave `assignee` out, so one task goes to the owner's board for the finding.");
  // A mixed list states each repository's route and keeps the owner-board route.
  expect(said[2]).toContain("For Aiden-HQ/AidenHQ, hand a published advisory upstream instead, with no branch or PR");
  expect(said[2]).toContain("For off/repo, report the verified finding to the owner privately instead, with no GitHub issue, comment, branch or PR");
  expect(said[2]).toContain("Nothing was filed: leave `assignee` out, so one task goes to the owner's board for the finding.");
  // The unassigned filing (the no-GitHub-tools fallback) lands on the owner's board; the gated agent filings created no task.
  const made = await childrenOf(w, second);
  expect(made).toHaveLength(1);
  expect(made[0]?.assignee_agent_id).toBeNull();
  expect(made[0]?.assignee_user_id).not.toBeNull();
}, 30_000);
