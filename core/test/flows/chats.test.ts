import { afterEach, expect, test } from "bun:test";
import { TaskId, type AgentId } from "../../src/kinds/index.ts";
import { comment, conversationChat, createTask, resumeWait, settleChat, sideChat, startChat, type Conversation } from "../../src/work/index.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// An agent has many chats: each is its own task with its own run and thread, treated as owner chat; one can be settled
// and comes back when anything is said on it; a side chat is about one task and never wakes that task's agent.

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// The chat and its first message are one transaction, so the first run answers that message.
const chatWith = async (l: LoopWorld, agent: AgentId, first: string) => {
  const made = await l.tx((x) => startChat(x, agent, l.owner, first));
  if ("code" in made) throw new Error(made.why);
  return made.task;
};
// A chat's box the test ends itself (`manualBoxes`): its row, once its attempt waits on it.
async function box(l: LoopWorld, task: TaskId) {
  await until("the box waits", async () => (await l.q("select s.id, s.wait from core.sandboxes s join core.attempts a on a.task_id = s.task_id and a.waiting->>'name' = s.wait where s.task_id = $1 and s.spec->>'mode' = 'agent'", [task]))[0]);
  const r = (await l.q("select id, wait from core.sandboxes where task_id = $1 order by created_at desc limit 1", [task]))[0];
  return { id: String(r?.id), wait: String(r?.wait) };
}
async function ends(l: LoopWorld, b: { id: string; wait: string }, result: Record<string, unknown>) {
  await l.tx(async (t) => {
    await t.tx.query("update core.sandboxes set state = 'exited', result = $2, ended_at = now() where id = $1", [b.id, JSON.stringify(result)]);
    await resumeWait(t, b.wait, { exited: true });
  });
}
const say = (l: LoopWorld, task: TaskId, body: string) => l.tx((x) => comment(x, task, { body, by: l.owner }));
const replies = async (l: LoopWorld, task: TaskId) => (await l.comments(task)).filter((c) => c.author.kind === "agent" && c.kind === "comment").map((c) => c.body);
const chatModel = "~z-ai/glm-flash-latest";
// A task title is cut at 120 characters.
const TITLE_MAX = 120;

test("two chats with one agent stay separate, and each run answers in its own chat", async () => {
  w = await loopWorld();
  const agent = await w.agent("aiden");
  w.replyAs(agent, { events: answer("Budget answer.") });
  const a = await chatWith(w, agent, "what is the budget?");
  await w.settled(a, 1);
  w.replyAs(agent, { events: answer("Offsite answer.") });
  const b = await chatWith(w, agent, "where is the offsite?");
  await w.settled(b, 1);
  expect(a).not.toBe(b);

  expect(await replies(w, a)).toEqual(["Budget answer."]);
  expect(await replies(w, b)).toEqual(["Offsite answer."]);
  // The second chat's run never saw the first chat's words.
  const specs = await w.specs(agent);
  const seen = JSON.stringify(specs.at(-1));
  expect(seen).toContain("where is the offsite?");
  expect(seen).not.toContain("what is the budget?");
  expect(specs.at(-1)?.fresh).toBe(true);
  // Both are owner chat: the chat model pick, and a standing task that the stall check leaves alone.
  expect(specs.slice(-2).map((x) => x.model)).toEqual([chatModel, chatModel]);
  expect((await w.q("select count(*)::int as n from core.tasks where chat_agent = $1 and aside_of is null", [agent]))[0]?.n).toBe(2);
  // Neither is the channel chat: that one is made on its own first message.
  expect((await w.q("select chat_task from core.agents where id = $1", [agent]))[0]?.chat_task).toBeNull();
});

test("a settled chat is out of the active list until something is said on it", async () => {
  w = await loopWorld();
  const agent = await w.agent("aiden");
  w.replyAs(agent, { events: answer("Hello.") });
  const chat = await chatWith(w, agent, "hi");
  await w.settled(chat, 1);

  const settled = () => w!.q("select settled_at is not null as settled from core.tasks where id = $1", [chat]).then((r) => r[0]?.settled);
  expect(await w.tx((x) => settleChat(x, chat, true, w!.owner))).toEqual({ settled: true });
  expect(await settled()).toBe(true);
  // Settling twice, and unsettling by hand, are plain.
  expect(await w.tx((x) => settleChat(x, chat, true, w!.owner))).toEqual({ settled: true });
  expect(await w.tx((x) => settleChat(x, chat, false, w!.owner))).toEqual({ settled: false });
  expect(await settled()).toBe(false);

  await w.tx((x) => settleChat(x, chat, true, w!.owner));
  w.replyAs(agent, { events: answer("Back again.") });
  await say(w, chat, "one more thing");
  expect(await settled()).toBe(false);
  await w.settled(chat, 2);
  expect(await replies(w, chat)).toEqual(["Hello.", "Back again."]);
});

test("a chat is settled only at rest, and only a chat", async () => {
  w = await loopWorld({ manualBoxes: true });
  const agent = await w.agent("aiden");
  const chat = await chatWith(w, agent, "think about it");
  const running = await box(w, chat);
  expect(await w.tx((x) => settleChat(x, chat, true, w!.owner))).toMatchObject({ code: "chat_busy" });
  await ends(w, running, { exit: "done", final: "Slow answer.", harnessSession: "t" });
  await w.settled(chat, 1);
  expect(await w.tx((x) => settleChat(x, chat, true, w!.owner))).toEqual({ settled: true });

  const task = await w.task(agent, { title: "plain" });
  expect(await w.tx((x) => settleChat(x, task, true, w!.owner))).toMatchObject({ code: "not_a_chat" });
});

test("a chat settles once its last turn has failed for good and its handed-out work is finished", async () => {
  w = await loopWorld({ manualBoxes: true });
  const agent = await w.agent("aiden");
  const chat = await chatWith(w, agent, "hello");
  await ends(w, await box(w, chat), { exit: "harness_failed", final: "", why: "codex app-server exited (1)", harnessSession: null });
  await until("the failure reply", async () => (await replies(w as LoopWorld, chat)).length || undefined);
  // The input that failed for good waits for a retry or a new message: the chat is at rest.
  expect(await w.tx((x) => settleChat(x, chat, true, w!.owner))).toEqual({ settled: true });
  await w.tx((x) => settleChat(x, chat, false, w!.owner));

  // The stalled-work check a chat's `task_create` schedules is no work handed out; a task under it still open is.
  const under = (title: string, markers: string[]) => w!.tx((x) => createTask(x, { title, assignee: { agent }, parent: chat, markers, by: w!.owner, authority: "owner", hold: true }));
  await under("check on the research", [`check:${chat}`]);
  expect(await w.tx((x) => settleChat(x, chat, true, w!.owner))).toEqual({ settled: true });
  await w.tx((x) => settleChat(x, chat, false, w!.owner));
  await under("research the market", []);
  expect(await w.tx((x) => settleChat(x, chat, true, w!.owner))).toMatchObject({ code: "chat_busy" });
});

test("a thread chat answers in its thread, the DM's chat without; each keeps its own context", async () => {
  w = await loopWorld();
  const agent = await w.agent("aiden");
  const owner = { kind: "connector" as const, connection: "attesting", externalId: "owner", attestedOwner: true };
  const thread: Conversation = { key: "attesting|acct|C0TEAM123|100.1", channel: "C0TEAM123", thread: "100.1", url: "https://example.slack.com/archives/C0TEAM123/p1001" };
  const inThread = await w.tx((x) => conversationChat(x, agent, owner, thread));
  const own = { key: "attesting|acct|D0||slack:bot", entry: "slack:bot" };
  const dm = await w.tx((x) => conversationChat(x, agent, owner, own));
  // A second message in the thread lands on the same chat, and so does a second on the DM's timeline.
  expect(await w.tx((x) => conversationChat(x, agent, owner, thread))).toBe(inThread);
  expect(await w.tx((x) => conversationChat(x, agent, owner, own))).toBe(dm);
  // The owner's DM with somebody else is a chat of its own, apart from the agent's DM and the Board's.
  expect(await w.tx((x) => conversationChat(x, agent, owner, { key: "attesting|acct|D9|" }))).not.toBe(dm);
  expect([inThread, dm]).not.toContain(undefined);
  expect(inThread).not.toBe(dm);
  // The thread is stored on its chat: the Board reads it as the link back.
  expect((await w.q("select conversation, conversation_channel, conversation_thread, conversation_url from core.tasks where id = $1", [inThread]))[0]).toEqual({
    conversation: thread.key, conversation_channel: "C0TEAM123", conversation_thread: "100.1", conversation_url: thread.url,
  });
  expect((await w.q("select conversation from core.tasks where id = $1", [dm]))[0]?.conversation).toBeNull();

  w.replyAs(agent, { events: answer("Thread answer.") }, { events: answer("DM answer.") });
  // The owner's words came in on the channel, so each answer relays there: the thread chat's in its thread, the DM's on
  // the main timeline.
  await w.tx((x) => comment(x, inThread!, { body: "in the thread", by: owner }));
  await w.tx((x) => comment(x, dm!, { body: "in the DM", by: owner }));
  await w.settled(inThread!, 1);
  await w.settled(dm!, 1);
  // The thread chat's answer goes back with that thread; the DM's carries none, so it posts on the timeline.
  const noticeOf = async (task: TaskId) => (await w!.q("select body from events.log where kind = 'notice.owner' and task_id = $1 and body->>'kind' = 'reply'", [task]))[0]?.body as Record<string, unknown>;
  expect(await noticeOf(inThread!)).toMatchObject({ channel: "C0TEAM123", thread: "100.1" });
  expect((await noticeOf(dm!)).thread).toBeUndefined();
  // Each chat's run saw only its own words.
  const seen = (await w.specs(agent)).map((x) => JSON.stringify(x));
  expect(seen.some((t) => t.includes("in the thread") && !t.includes("in the DM"))).toBe(true);
  expect(seen.some((t) => t.includes("in the DM") && !t.includes("in the thread"))).toBe(true);
});

test("a side chat is linked to its task, shows the task as data, and never wakes the task's agent", async () => {
  w = await loopWorld();
  const lead = await w.agent("chief-of-staff");
  const worker = await w.agent("worker");
  w.replyAs(worker, { events: calls(fnCall("r0", "core__task_get", "{}")) }, { events: answer("Done: shipped it.") });
  const task = await w.task(worker, { title: "Ship the report" });
  await w.settled(task, 1);
  const before = await w.q("select count(*)::int as n from core.attempts where task_id = $1", [task]);
  const thread = (await w.comments(task)).length;

  w.replyAs(lead, { events: answer("It shipped on Friday.") });
  const asked = await w.tx((x) => sideChat(x, task, w!.owner, "did the report ship?", lead));
  if ("code" in asked) throw new Error(asked.why);
  const side = asked.task;
  await w.settled(side, 1);
  expect(await replies(w, side)).toEqual(["It shipped on Friday."]);
  // The same side chat takes the next question.
  expect((await w.tx((x) => sideChat(x, task, w!.owner, "and the numbers?", lead)) as { task: string }).task).toBe(side);
  expect(await w.q("select aside_of, chat_agent, assignee_agent_id from core.tasks where id = $1", [side])).toEqual([{ aside_of: task, chat_agent: lead, assignee_agent_id: lead }]);

  const seen = JSON.stringify((await w.specs(lead))[0]);
  expect(seen).toContain("The task the owner is asking about");
  expect(seen).toContain("Ship the report");
  expect(seen).toContain("Done: shipped it.");
  // Nothing was posted on the task and its agent did not run again.
  expect((await w.comments(task)).length).toBe(thread);
  expect(await w.q("select count(*)::int as n from core.attempts where task_id = $1", [task])).toEqual(before);
});

test("a chat's title cut at an emoji leaves no lone surrogate", async () => {
  w = await loopWorld();
  const agent = await w.agent("aiden");
  const chat = await chatWith(w, agent, `${"a".repeat(TITLE_MAX - 4)}😀😀😀 tail`);
  const title = String((await w.q("select title from core.tasks where id = $1", [chat]))[0]?.title);
  expect(title).toBe(`${"a".repeat(TITLE_MAX - 4)}😀...`);
  expect(() => encodeURIComponent(title)).not.toThrow();
});
