import { afterEach, expect, test } from "bun:test";
import { TaskId, type AgentId } from "../../src/kinds/index.ts";
import { ACK, FAILED_REPLY, type StreamEvent } from "../../src/loop/index.ts";
import { comment } from "../../src/work/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { answer, calls, fnCall, inputOf, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";
import { channelChat } from "../chat-fixture.ts";

// Owner chat on the same loop: streaming, mid-turn messages, the acknowledgement, the promise check, the failure reply,
// and a chat that never waits on a timer, a decision or a delivery.

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));
const outputs = (body: Record<string, unknown> | undefined) => inputOf(body).filter((i) => i["type"] === "function_call_output").map((i) => String(i["output"]));

async function chatAgent(l: LoopWorld, key = "aiden"): Promise<{ agent: AgentId; chat: TaskId }> {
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
const replies = async (l: LoopWorld, task: TaskId) => (await l.comments(task)).filter((c) => c.author.kind === "agent" && c.kind === "comment").map((c) => c.body);
const childOf = async (l: LoopWorld, parent: TaskId, title: string) => TaskId.parse((await l.q("select id from core.tasks where parent_id = $1 and title = $2", [parent, title]))[0]?.id);

test("owner chat streams and replies on the same loop", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  const seen: StreamEvent[] = [];
  const off = w.stream.subscribe(w.ws, chat, (e) => seen.push(e));
  w.replyAs(agent, { events: answer("Morning! Two meetings today.") });
  await say(w, chat, "what's on today?");
  await w.settled(chat, 2);
  off();
  expect(seen.some((e) => "delta" in e && e.delta.includes("Two meetings"))).toBe(true);
  expect(seen.at(-1)).toMatchObject({ done: true });
  expect(await replies(w, chat)).toEqual(["Morning! Two meetings today."]);
  const run = String((await w.attempts(chat)).at(-1)?.id);
  expect(await w.steps(run)).toEqual(["admitted", "inputs", "context", "m1", "finish"]);
  // The chat runs on the agent's chat pick.
  expect(w.bodies().at(-1)?.["model"]).toBe("~z-ai/glm-flash-latest");
});

test("owner message during a chat turn is answered next", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  w.replyAs(agent, { headersMs: 1_200, events: answer("First answer.") }, { events: answer("Second answer.") });
  await say(w, chat, "first question");
  await until("the first call is in flight", async () => w?.bodies().length === 2 || undefined);
  await say(w, chat, "second question");
  await w.settled(chat, 3);
  expect(await replies(w, chat)).toEqual(["First answer.", "Second answer."]);
  const input = inputOf(w.bodies().at(-1)).map((i) => String(i["content"] ?? ""));
  const first = input.indexOf("First answer.");
  expect(first).toBeGreaterThan(-1);
  expect(input.indexOf("second question")).toBeGreaterThan(first);
});

test("slow first call posts the acknowledgement once", async () => {
  w = await loopWorld({ ackAfterMs: 500, attempts: 2 });
  const { agent, chat } = await chatAgent(w);
  // The first try is slow and fails, so the engine reruns the item; its acknowledgement is not posted again.
  w.replyAs(agent, { headersMs: 1_000, status: 500, body: "down" }, { headersMs: 1_000, events: answer("Here it is.") });
  await say(w, chat, "dig into last quarter");
  await w.settled(chat, 2);
  const said = await w.comments(chat);
  expect(said.filter((c) => c.body === ACK).map((c) => c.kind)).toEqual(["notice"]);
  expect(said.findIndex((c) => c.body === ACK)).toBeLessThan(said.findIndex((c) => c.body === "Here it is."));
  expect((await w.attempts(chat)).length).toBe(2);
  expect((await w.q("select count(*)::int as n from core.inputs where task_id = $1", [chat]))[0]?.n).toBe(2);
});

test("deferred promise continues the same attempt", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  w.replyAs(agent, { events: answer("On it, I'll get back to you.") }, { events: answer("DEFERRED") }, { events: answer("Revenue was up 12%.") });
  await say(w, chat, "how did revenue do?");
  await w.settled(chat, 2);
  expect(await replies(w, chat)).toEqual(["Revenue was up 12%."]);
  expect(String(inputOf(w.bodies().at(-1)).at(-1)?.["content"])).toContain("Answer now, or file the work with task_create");
});

test("failed chat turn still replies", async () => {
  w = await loopWorld({ attempts: 3 });
  const { agent, chat } = await chatAgent(w);
  const down = { status: 500, body: "down" };
  w.replyAs(agent, down, down, down);
  await say(w, chat, "hello");
  await until("the turn fails", async () => (await w?.attempts(chat))?.at(-1)?.state === "failed" || undefined);
  await until("the failure reply", async () => (await replies(w as LoopWorld, chat)).length || undefined);
  expect(await replies(w, chat)).toEqual([FAILED_REPLY]);

  const other = await chatAgent(w, "other");
  w.replyAs(other.agent, down, down, { events: answer("Back now.") });
  await say(w, other.chat, "hello");
  await w.settled(other.chat, 2);
  expect(await replies(w, other.chat)).toEqual(["Back now."]);
});

test("destructive work from chat goes to a self-task", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  await w.tool(agent, "mail", "delete_all", { access: "destructive" });
  await w.tool(agent, "mail", "read");
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "delete the old mail", body: "Delete it.", assignee: { agent: "aiden" } })) }, { events: answer("Started on it.") });
  // The filed task's own run asks for the destructive write; the reviewer sends it to the owner, and it waits there.
  const escalate = JSON.stringify({ decision: "escalate", reason_code: "private_disclosure", reason: "the owner should see this", findings: [] });
  w.replyAs(agent, { events: calls(call("d1", "mail__delete_all", {})) }, { events: answer(escalate) });
  await say(w, chat, "delete all my old mail");
  await w.settled(chat, 2);
  const tools = JSON.stringify(w.bodies().find((b) => JSON.stringify(b["input"]).includes("delete all my old mail"))?.["tools"]);
  expect(tools).toContain("mail__read");
  expect(tools).not.toContain("mail__delete_all");
  const child = await childOf(w, chat, "delete the old mail");
  await until("the self-task waits on the owner", async () => (await w?.q("select status from core.tasks where id = $1", [child]))?.[0]?.status === "waiting_owner" || undefined);
  w.replyAs(agent, { events: answer("Still here.") });
  await say(w, chat, "anything else?");
  await w.settled(chat, 3);
  expect((await replies(w, chat)).at(-1)).toBe("Still here.");
});

test("stalled filed work is reported after 30 minutes, and chat messages never consume the check", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  const b = await w.agent("b");
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "long research", body: "Research it.", assignee: { agent: "b" } })) }, { events: answer("Filed it.") });
  w.replyAs(b, { events: answer("NO_REPLY") });
  await say(w, chat, "research the market");
  await w.settled(chat, 2);
  const child = await childOf(w, chat, "long research");
  const check = await childOf(w, chat, `check task #${Number((await w.q("select number from core.tasks where id = $1", [child]))[0]?.number)}`);
  for (const [i, minutes] of [1, 10].entries()) {
    w.clock.offsetMs = minutes * 60_000;
    w.replyAs(agent, { events: answer(`answer ${i}`) });
    await say(w, chat, `message ${i}`);
    await w.settled(chat, 3 + i);
    await w.core.pass();
  }
  expect((await w.attempts(check)).length).toBe(0);
  w.clock.offsetMs = 31 * 60_000;
  w.replyAs(agent, { events: calls(call("k1", "core__report", { body: "Task long research is still open." }), call("k2", "core__task_close", { status: "done" })) }, { events: answer("NO_REPLY") });
  await w.core.pass();
  await w.settled(check);
  const notes = (await w.comments(chat)).filter((c) => c.kind === "notice" && c.body.includes("still open"));
  expect(notes.length).toBe(1);
  expect((await w.attempts(check)).length).toBe(1);
  expect((await w.attempts(chat)).length).toBe(4);
}, 20_000);

test("a finished child's check posts nothing", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  const b = await w.agent("b");
  w.replyAs(agent, { events: calls(call("c1", "core__task_create", { title: "quick job", body: "Do it.", assignee: { agent: "b" } })) }, { events: answer("Filed it.") });
  w.replyAs(b, { events: calls(call("x", "core__task_close", { status: "done" })) }, { events: answer("Done.") });
  await say(w, chat, "do the quick job");
  await w.settled(chat, 2);
  const child = await childOf(w, chat, "quick job");
  await w.settled(child);
  // The child's own answer reaches the chat as `child.done`.
  w.replyAs(agent, { events: answer("The quick job is done.") });
  await w.settled(chat, 3);
  const before = w.bodies().length;
  w.clock.offsetMs = 31 * 60_000;
  await w.core.pass();
  const check = TaskId.parse((await w.q("select task_id from core.task_markers where marker = $1", [`check:${child}`]))[0]?.task_id);
  await w.settled(check);
  expect((await w.q("select status from core.tasks where id = $1", [check]))[0]?.status).toBe("done");
  expect((await w.comments(chat)).filter((c) => c.kind === "notice")).toEqual([]);
  // The check bought no model call.
  expect(w.bodies().length - before).toBe(0);
});

test("unknown delivery never parks chat", async () => {
  let vendor = 0;
  const executor: Executor = { execute: async () => (vendor++, { outcome: "unknown", why: "the connection dropped after the claim" }) };
  w = await loopWorld({ executor });
  const { agent, chat } = await chatAgent(w);
  await w.tool(agent, "slack", "post", { access: "write" });
  w.replyAs(agent, { events: calls(call("s1", "slack__post", { q: "hello team" })) }, { events: answer("I sent it, but its delivery is unconfirmed.") });
  await say(w, chat, "post hello to the team");
  await w.settled(chat, 2);
  expect(outputs(w.bodies().at(-1))[0]).toStartWith("error: delivery_unknown:");
  expect(outputs(w.bodies().at(-1))[0]).toContain("slack.post; followed up on task");
  w.replyAs(agent, { events: answer("Yes?") });
  await say(w, chat, "and now?");
  await w.settled(chat, 3);
  const write = (await w.q("select id, effect_key, wait_task, state from core.writes where workspace_id = $1", [w.ws]))[0];
  const self = TaskId.parse(write?.wait_task);
  expect((await w.q("select status, waiting_on->>'kind' as kind from core.tasks where id = $1", [self]))[0]).toEqual({ status: "waiting_owner", kind: "delivery" });

  w.replyAs(agent, { events: calls(call("r1", "core__report", { body: "The owner confirmed the post was delivered." }), call("r2", "core__task_close", { status: "done" })) }, { events: answer("NO_REPLY") });
  const user = w.ownerId;
  await w.tx((x) => w?.core.writes.resolveUnknown(x.tx, x.ws, String(write?.id), "delivered", { user }) ?? Promise.resolve(undefined));
  await w.settled(self);
  expect((await w.comments(chat)).filter((c) => c.kind === "notice" && c.body.includes("delivered")).length).toBe(1);
  expect((await w.attempts(chat)).length).toBe(3);
  expect(vendor).toBe(1);
  expect((await w.q("select effect_key from core.writes where id = $1", [write?.id]))[0]?.effect_key).toBe(write?.effect_key);
});

test("a held chat write the owner approves is sent by its self-task", async () => {
  let vendor = 0;
  const executor: Executor = { execute: async () => (vendor++, { outcome: "delivered", result: { ok: true } }) };
  w = await loopWorld({ executor, gate: async () => "escalate" });
  const { agent, chat } = await chatAgent(w);
  await w.tool(agent, "slack", "post", { access: "write" });
  w.replyAs(agent, { events: calls(call("s1", "slack__post", { q: "hello" })) }, { events: answer("That post waits on your approval.") });
  await say(w, chat, "post hello");
  await w.settled(chat, 2);
  expect(outputs(w.bodies().at(-1))[0]).toStartWith("error: awaiting_owner:");
  expect(outputs(w.bodies().at(-1))[0]).toContain("slack.post; followed up on task");
  expect(vendor).toBe(0);
  const dec = (await w.q("select id, digest, task_id from core.decisions where workspace_id = $1", [w.ws]))[0];
  const self = TaskId.parse(dec?.task_id);
  w.replyAs(agent, { events: calls(call("r1", "core__report", { body: "Posted after your approval." }), call("r2", "core__task_close", { status: "done" })) }, { events: answer("NO_REPLY") });
  const user = w.ownerId;
  await w.tx((x) => w?.core.writes.decide(x.tx, x.ws, String(dec?.id), { digest: String(dec?.digest), decision: "approve", by: { user }, via: "board" }) ?? Promise.resolve(undefined));
  await w.settled(self);
  expect(vendor).toBe(1);
  expect(String(inputOf(w.bodies().at(-2)).find((i) => String(i["content"] ?? "").includes("The owner approved the held write"))?.["content"])).toContain('"ok":true');
  expect((await w.comments(chat)).filter((c) => c.kind === "notice" && c.body.includes("Posted after")).length).toBe(1);
});

test("an engineer's self-task that sends the owner-approved write may report it without another call", async () => {
  const executor: Executor = { execute: async () => ({ outcome: "delivered", result: { ok: true } }) };
  w = await loopWorld({ executor, gate: async () => "escalate" });
  const { agent, chat } = await chatAgent(w);
  await w.tool(agent, "code", "code_session");
  await w.tool(agent, "slack", "post", { access: "write" });
  w.replyAs(agent, { events: calls(call("s1", "slack__post", { q: "hello" })) }, { events: answer("That post waits on your approval.") });
  await say(w, chat, "post hello");
  await w.settled(chat, 2);
  const dec = (await w.q("select id, digest, task_id from core.decisions where workspace_id = $1", [w.ws]))[0];
  const self = TaskId.parse(dec?.task_id);
  w.replyAs(agent, { events: answer("Posted after your approval.") });
  const user = w.ownerId;
  await w.tx((x) => w?.core.writes.decide(x.tx, x.ws, String(dec?.id), { digest: String(dec?.digest), decision: "approve", by: { user }, via: "board" }) ?? Promise.resolve(undefined));
  await w.settled(self);
  const said = [...(await w.comments(self)), ...(await w.comments(chat))].map((c) => c.body);
  expect(said.some((b) => b.includes("Posted after your approval."))).toBe(true);
  expect(said.some((b) => b.includes("Stopped before finishing"))).toBe(false);
});

test("an owner-key comment as the newest owner input keeps the reply off the channel ", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  const channel = { kind: "connector" as const, connection: "attesting", externalId: "owner", attestedOwner: true };
  const relayed = async () => (await w?.q("select body->>'text' as text from events.log where kind = 'notice.owner' and body->>'kind' = 'reply' and body->>'via' = 'attesting'")) ?? [];
  w.replyAs(agent, { events: answer("Seen.") }, { events: answer("Relayed.") });
  // The channel word is held; the owner's own comment follows and starts the run with both as its inputs.
  await w.tx((x) => comment(x, chat, { body: "Ping me when it is done.", by: channel, hold: true }));
  await say(w, chat, "Heads-up from the board.");
  await until("the reply", async () => ((await replies(w as LoopWorld, chat)).length === 1 ? true : undefined));
  expect(await relayed()).toEqual([]);
  // Control: the channel word as the newest owner input does relay.
  await w.tx((x) => comment(x, chat, { body: "And on Telegram?", by: channel }));
  await until("the relayed reply", async () => ((await relayed()).length === 1 ? true : undefined));
});

test("a run no word of the owner's started (their reminder) answers on the channel they last wrote from", async () => {
  w = await loopWorld();
  const { agent, chat } = await chatAgent(w);
  const channel = { kind: "connector" as const, connection: "attesting", externalId: "owner", attestedOwner: true };
  const relayed = async () => (await w?.q("select body->>'text' as text from events.log where kind = 'notice.owner' and body->>'kind' = 'reply' and body->>'via' = 'attesting'")) ?? [];
  const at = new Date(Date.now() + 3_600_000);
  w.replyAs(agent, { events: calls(call("c1", "core__remind_at", { at: at.toISOString(), note: "is it live?" })) }, { events: answer("I'll check in an hour.") });
  await w.tx((x) => comment(x, chat, { body: "Tell me when it is live.", by: channel }));
  await until("the first reply", async () => ((await relayed()).length === 1 ? true : undefined));
  w.replyAs(agent, { events: answer("It is live.") });
  w.clock.offsetMs = 3_601_000;
  await w.core.pass();
  await until("the reminder's reply on the channel", async () => ((await relayed()).some((r) => r.text === "It is live.") ? true : undefined));
});
