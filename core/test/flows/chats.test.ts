import { afterEach, expect, test } from "bun:test";
import { TaskId, type AgentId } from "../../src/kinds/index.ts";
import { attach, close, comment, conversationChat, resumeWait, sideChat, startChat, type Conversation } from "../../src/work/index.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// An agent has many chats: each is its own task with its own run and thread, treated as owner chat; a new one sees the
// titles of the recent ones, in the owner's own chats alone; a side chat is about one task and never wakes that task's agent.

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
const RECENT = "## Your recent chats";
// The recent chats block of an agent's latest run, as its turn prompt carries it; "" when it has none.
const recentOf = async (l: LoopWorld, agent: AgentId) => {
  const prompt = String((await l.specs(agent)).at(-1)?.prompt);
  return prompt.includes(RECENT) ? (prompt.slice(prompt.indexOf(RECENT)).split("\n\n## ")[0] ?? "") : "";
};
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
  // The second chat's run saw the first chat's title among the recent ones, and nothing said under it.
  const specs = await w.specs(agent);
  const seen = JSON.stringify(specs.at(-1));
  expect(seen).toContain("where is the offsite?");
  expect(seen).not.toContain("Budget answer.");
  expect(seen.split("what is the budget?")).toHaveLength(seen.split(RECENT).length);
  expect(specs.at(-1)?.fresh).toBe(true);
  // Both are owner chat: the chat model pick, and a standing task that the stall check leaves alone.
  expect(specs.slice(-2).map((x) => x.model)).toEqual([chatModel, chatModel]);
  expect((await w.q("select count(*)::int as n from core.tasks where chat_agent = $1 and aside_of is null", [agent]))[0]?.n).toBe(2);
  // Neither is the channel chat: that one is made on its own first message.
  expect((await w.q("select chat_task from core.agents where id = $1", [agent]))[0]?.chat_task).toBeNull();
});

test("a chat's run lists the agent's five other chats with the newest word, never side chats", async () => {
  w = await loopWorld();
  const l = w;
  const agent = await l.agent("aiden");
  const other = await l.agent("helper");
  const started = async (who: AgentId, first: string) => {
    l.replyAs(who, { events: answer("Ok.") });
    const id = await chatWith(l, who, first);
    await l.settled(id, 1);
    return id;
  };
  const chats: TaskId[] = [];
  for (const n of [1, 2, 3, 4, 5, 6]) chats.push(await started(agent, `topic ${n}`));
  await started(other, "another agent's topic");
  const task = await l.task(other, { title: "Ship the report" });
  l.replyAs(agent, { events: answer("Not yet.") });
  const side = await l.tx((x) => sideChat(x, task, l.owner, "did it ship?", agent));
  if ("code" in side) throw new Error(side.why);
  await l.settled(side.task, 1);
  // A word on the oldest chat brings it to the front.
  l.replyAs(agent, { events: answer("Ok.") }, { events: answer("Ok.") });
  await say(l, chats[0]!, "back to this");
  await l.settled(chats[0]!, 2);
  await started(agent, "what did we decide?");

  const block = await recentOf(l, agent);
  expect(block).toContain("`core__task_search` with `messages: true`");
  expect(block.split("\n").flatMap((line) => /^- T-\d+, \S+Z: (.*)$/.exec(line)?.slice(1) ?? [])).toEqual(["topic 1", "topic 6", "topic 5", "topic 4", "topic 3"]);
});

test("recent chats reach only the owner's own chat: not a task, a thread chat, or a run woken by someone else's words", async () => {
  w = await loopWorld();
  const l = w;
  const agent = await l.agent("aiden");
  l.replyAs(agent, { events: answer("Ok.") });
  await l.settled(await chatWith(l, agent, "the acquisition plan"), 1);
  l.replyAs(agent, { events: answer("Ok.") });
  const chat = await chatWith(l, agent, "lunch");
  await l.settled(chat, 1);
  expect(await recentOf(l, agent)).toContain("the acquisition plan");

  l.replyAs(agent, { events: calls(fnCall("r0", "core__task_get", "{}")) }, { events: answer("Done.") });
  await l.settled(await l.task(agent, { title: "plain work" }), 1);
  expect(await recentOf(l, agent)).toBe("");

  // A thread chat answers where others read, though the owner is the one asking.
  const by = { kind: "connector" as const, connection: "attesting", externalId: "owner", attestedOwner: true };
  const thread = await l.tx((x) => conversationChat(x, agent, by, { key: "attesting|acct|C0TEAM123|100.1", channel: "C0TEAM123", thread: "100.1" }));
  l.replyAs(agent, { events: answer("Ok.") });
  await l.tx((x) => comment(x, thread!, { body: "in the thread", by }));
  await l.settled(thread!, 1);
  expect(await recentOf(l, agent)).toBe("");

  // Someone else's words on the owner's chat: the run has no owner authority.
  l.replyAs(agent, { events: answer("Ok.") });
  await l.tx((x) => comment(x, chat, { body: "a stranger wrote", by: { kind: "connector", connection: "attesting", externalId: "stranger", attestedOwner: false } }));
  await l.settled(chat, 2);
  expect(String((await l.specs(agent)).at(-1)?.prompt)).toContain("a stranger wrote");
  expect(await recentOf(l, agent)).toBe("");
});

test("work handed out from a chat reports back to that chat after newer chats exist", async () => {
  w = await loopWorld();
  const l = w;
  const agent = await l.agent("aiden");
  const worker = await l.agent("worker");
  l.replyAs(agent, { events: calls(fnCall("c0", "core__task_create", JSON.stringify({ title: "research the market", body: "Size it.", assignee: { agent: "worker" } }))) }, { events: answer("On it.") });
  l.replyAs(worker, { events: calls(fnCall("r0", "core__task_get", "{}")) }, { events: answer("The market is large.") });
  const asked = await chatWith(l, agent, "look into the market");
  await l.settled(asked, 1);
  const child = TaskId.parse((await l.q("select id from core.tasks where parent_id = $1 and title = 'research the market'", [asked]))[0]?.id);
  await l.settled(child, 1);
  l.replyAs(agent, { events: answer("Ok.") }, { events: answer("The research is in.") });
  const newer = await chatWith(l, agent, "something else");
  await l.settled(newer, 1);
  await l.tx((x) => close(x, child, "done", { kind: "system" }));
  await l.settled(asked, 2);
  expect(await replies(l, asked)).toEqual(["On it.", "The research is in."]);
  expect(await replies(l, newer)).toEqual(["Ok."]);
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

test("a first chat message's file and a later message's file are named in the run's context and readable", async () => {
  w = await loopWorld();
  const l = w;
  const agent = await l.agent("aiden");
  const image = Buffer.from("not-really-a-png");
  const request = crypto.randomUUID();
  const upload = [{ name: "shot.png", mime: "image/png", bytes: image }];
  l.replyAs(agent, { events: calls(fnCall("f0", "core__task_files", "{}")) }, { events: answer("I see the image.") });
  const made = await l.tx((x) => startChat(x, agent, l.owner, "what is in this image?", request, upload));
  if ("code" in made) throw new Error(made.why);
  const chat = made.task;
  await l.settled(chat, 1);
  // A resend under the same request returns the same chat and comment, and keeps one copy of each file.
  expect(await l.tx((x) => startChat(x, agent, l.owner, "what is in this image?", request, upload))).toEqual(made);
  expect(await l.q("select count(*)::int as n from core.attachments where task_id = $1", [chat])).toEqual([{ n: 1 }]);

  const imageId = String((await l.q("select id from core.attachments where task_id = $1 and name = 'shot.png'", [chat]))[0]?.id);
  const first = String((await l.specs(agent))[0]?.fullPrompt);
  expect(first).toContain("task_file_read");
  expect(first).toContain(`- ${imageId} shot.png (image/png, ${image.length} bytes)`);
  expect(l.calls(agent).find((c) => c.name === "core__task_files")?.text).toContain(`- ${imageId} shot.png (image/png, ${image.length} bytes)`);

  // The later message's file is attached before its comment wakes the run; the run reads the first message's image.
  const number = Number((await l.q("select number from core.tasks where id = $1", [chat]))[0]?.number);
  l.replyAs(agent, { events: calls(fnCall("r0", "core__task_file_read", JSON.stringify({ task: number, file: imageId }))) }, { events: answer("The notes are here.") });
  const notes = "the answer is 42";
  const notesId = await l.tx(async (x) => {
    const id = await attach(x, chat, { name: "notes.txt", mime: "text/plain", bytes: Buffer.from(notes), by: l.owner });
    await comment(x, chat, { body: "and read the notes", by: l.owner });
    return id;
  });
  await l.settled(chat, 2);
  const second = String((await l.specs(agent))[1]?.fullPrompt);
  expect(second).toContain(`- ${imageId} shot.png (image/png, ${image.length} bytes)`);
  expect(second).toContain(`- ${notesId} notes.txt (text/plain, ${Buffer.byteLength(notes)} bytes)`);
  const read = l.calls(agent).find((c) => c.name === "core__task_file_read");
  expect(read?.text).toContain("Image shot.png");
  expect(read?.images).toHaveLength(1);
});

test("a chat's title cut at an emoji leaves no lone surrogate", async () => {
  w = await loopWorld();
  const agent = await w.agent("aiden");
  const chat = await chatWith(w, agent, `${"a".repeat(TITLE_MAX - 4)}😀😀😀 tail`);
  const title = String((await w.q("select title from core.tasks where id = $1", [chat]))[0]?.title);
  expect(title).toBe(`${"a".repeat(TITLE_MAX - 4)}😀...`);
  expect(() => encodeURIComponent(title)).not.toThrow();
});
