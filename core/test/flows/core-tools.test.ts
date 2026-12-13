import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { TaskId } from "../../src/kinds/index.ts";
import { search } from "../../src/search/index.ts";
import { forget, MEMORY_MAX, note, read, rewrite } from "../../src/memory/index.ts";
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
test("a full memory names its lines by size, and a note's `drop` frees room in the same call", async () => {
  w = await fresh();
  const agent = await w.agent("a");
  const ws = w.ws;
  let n = 0;
  const key = (now: Date) => ({ attempt: `x${n}`, effectKey: `k${n++}`, item: "item", now });
  const now = new Date("2026-12-06T12:00:00Z");
  const noted = (fact: string, drop?: string[]) => w?.tx((x) => note(x.tx, ws, agent, { fact, src: "WOR-1", day: "2026-12-06", ends: "never", drop }, key(now)));
  for (let i = 0; i < 8; i++) expect(await noted(`Fact ${i}: ${"detail ".repeat(60)}`)).toEqual({ ok: true });
  expect(await noted(`Fact 8: ${"detail ".repeat(60)}`)).toEqual({ ok: true });
  const full = await noted(`Fact 9: ${"detail ".repeat(60)}`);
  expect(full).toMatchObject({ code: "memory_full", why: expect.stringMatching(/over the 4096 limit[\s\S]*1\. \d+ chars: Fact 0/) });
  // A drop that frees too little changes nothing; a quote that matches nothing or several is refused.
  expect(await noted("x".repeat(500), ["Fact 0:"])).toMatchObject({ code: "memory_full", why: expect.stringContaining("forgot nothing") });
  expect(await noted(`Fact 9: ${"detail ".repeat(60)}`, ["Fact"])).toMatchObject({ code: "ambiguous" });
  expect(await noted(`Fact 9: ${"detail ".repeat(60)}`, ["nothing like it"])).toMatchObject({ code: "not_found" });
  expect(await noted(`Fact 9: ${"detail ".repeat(60)}`, ["Fact 0:", "Fact 1:"])).toEqual({ ok: true });
  const after = await w.tx((x) => read(x.tx, ws, agent, now));
  if ("kind" in after) throw new Error(after.why);
  expect(after.facts.map((f) => f.fact.slice(0, 6))).toEqual(["Fact 2", "Fact 3", "Fact 4", "Fact 5", "Fact 6", "Fact 7", "Fact 8", "Fact 9"]);
  // A dropped fact stays forgotten.
  expect(await noted(`Fact 0: ${"detail ".repeat(60)}`)).toMatchObject({ code: "forgotten" });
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
  // A rewrite names the fact it refuses.
  expect(await w.tx((x) => rewrite(x.tx, ws, agent, { facts: [{ date: "2026-12-06", src: "WOR-1", fact: "y".repeat(501), ends: "when #12 closes" }], digest: m.digest }, key(now)))).toMatchObject({ code: "bad_fact", why: expect.stringContaining("facts[0]: ") });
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
