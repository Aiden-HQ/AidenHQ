import { afterEach, expect, test } from "bun:test";
import { TaskId, type AgentId } from "../../src/kinds/index.ts";
import { comment, createTask, settleChat, sideChat, startChat } from "../../src/work/index.ts";
import { answer, inputOf, loopWorld, type LoopWorld } from "../loop-world.ts";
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
const say = (l: LoopWorld, task: TaskId, body: string) => l.tx((x) => comment(x, task, { body, by: l.owner }));
const replies = async (l: LoopWorld, task: TaskId) => (await l.comments(task)).filter((c) => c.author.kind === "agent" && c.kind === "comment").map((c) => c.body);
const chatModel = "~z-ai/glm-flash-latest";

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
  const seen = JSON.stringify(inputOf(w.bodies().at(-1)));
  expect(seen).toContain("where is the offsite?");
  expect(seen).not.toContain("what is the budget?");
  // Both are owner chat: the chat model pick, and a standing task that the stall check leaves alone.
  expect(w.bodies().slice(-2).map((x) => x["model"])).toEqual([chatModel, chatModel]);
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
  w = await loopWorld();
  const agent = await w.agent("aiden");
  w.replyAs(agent, { headersMs: 1_500, events: answer("Slow answer.") });
  const chat = await chatWith(w, agent, "think about it");
  await until("the run is in flight", async () => w?.bodies().length === 1 || undefined);
  expect(await w.tx((x) => settleChat(x, chat, true, w!.owner))).toMatchObject({ code: "chat_busy" });
  await w.settled(chat, 1);
  expect(await w.tx((x) => settleChat(x, chat, true, w!.owner))).toEqual({ settled: true });

  const task = await w.task(agent, { title: "plain" });
  expect(await w.tx((x) => settleChat(x, task, true, w!.owner))).toMatchObject({ code: "not_a_chat" });
});

test("a chat settles once its last turn has failed for good and its handed-out work is finished", async () => {
  w = await loopWorld({ attempts: 1 });
  const agent = await w.agent("aiden");
  w.replyAs(agent, { status: 500, body: "down" });
  const chat = await chatWith(w, agent, "hello");
  await until("the turn fails", async () => (await w?.attempts(chat))?.at(-1)?.state === "failed" || undefined);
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

test("a side chat is linked to its task, shows the task as data, and never wakes the task's agent", async () => {
  w = await loopWorld();
  const lead = await w.agent("chief-of-staff");
  const worker = await w.agent("worker");
  w.replyAs(worker, { events: answer("Done: shipped it.") });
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
  // The same side chat takes the next question; a side chat has none of its own.
  expect((await w.tx((x) => sideChat(x, task, w!.owner, "and the numbers?", lead)) as { task: string }).task).toBe(side);
  expect(await w.tx((x) => sideChat(x, side, w!.owner, "meta?", lead))).toMatchObject({ code: "no_aside_on_aside" });
  expect(await w.q("select aside_of, chat_agent, assignee_agent_id from core.tasks where id = $1", [side])).toEqual([{ aside_of: task, chat_agent: lead, assignee_agent_id: lead }]);
  // Turned off, the lead takes no follow-up: the owner is told, and nothing is posted that no one would answer.
  await w.q("update core.agents set enabled = false where id = $1", [lead]);
  const posted = (await w.comments(side)).length;
  expect(await w.tx((x) => sideChat(x, task, w!.owner, "still there?", lead))).toMatchObject({ code: "agent_off" });
  expect((await w.comments(side)).length).toBe(posted);
  await w.q("update core.agents set enabled = true where id = $1", [lead]);

  const seen = JSON.stringify(inputOf(w.bodies(lead)[0]));
  expect(seen).toContain("The task the owner is asking about");
  expect(seen).toContain("Ship the report");
  expect(seen).toContain("Done: shipped it.");
  // Nothing was posted on the task and its agent did not run again.
  expect((await w.comments(task)).length).toBe(thread);
  expect(await w.q("select count(*)::int as n from core.attempts where task_id = $1", [task])).toEqual(before);
});
