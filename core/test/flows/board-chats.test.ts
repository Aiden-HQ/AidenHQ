import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { TaskId } from "../../src/kinds/index.ts";
import { boardWorld, type BoardWorld } from "../board-world.ts";

// The Board's chat routes: several chats per agent, settling and bringing one back, and the side chat beside a task.

let w: BoardWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const Made = z.object({ identifier: z.string(), task: z.string(), comment: z.string() });
const Row = z.object({ task: z.object({ id: z.string() }), open: z.boolean(), settled: z.boolean(), current: z.boolean(), link: z.string().nullable(), source: z.string().nullable() });
const Listed = z.object({ current: z.string().nullable(), currentRow: Row.nullable(), earlier: z.array(Row) });
const chats = async (x: BoardWorld, key: string) => Listed.parse((await x.call("GET", "/api/agents/:key/chats", { params: { key } })).body);
const newChat = async (x: BoardWorld, agent: string, text: string) => TaskId.parse(Made.parse((await x.call("POST", "/api/chats", { input: { agent, text } })).body).task);

test("an agent's chats are separate tasks, listed beside its channel chat", async () => {
  const x = (w = await boardWorld());
  await x.agent("chief-of-staff");
  await x.agent("helper");
  const a = await newChat(x, "helper", "What is the budget?\nPlease be brief");
  const b = await newChat(x, "helper", "Where is the offsite?");
  expect(a).not.toBe(b);
  expect(await x.q("select title, chat_agent is not null as chat from core.tasks where id = any($1::uuid[]) order by number", [[a, b]])).toEqual([
    { title: "What is the budget?", chat: true },
    { title: "Where is the offsite?", chat: true },
  ]);
  // Each message is the first comment of its own chat.
  expect((await x.q("select task_id, body from core.comments where task_id = any($1::uuid[]) order by task_id", [[a, b]])).map((c) => [c.task_id, c.body]).sort()).toEqual([[a, "What is the budget?\nPlease be brief"], [b, "Where is the offsite?"]].sort());

  // Neither is the channel chat: the agent's own message route makes that one, beside them.
  expect(await chats(x, "helper")).toMatchObject({ current: null, currentRow: null, earlier: [{ current: false }, { current: false }] });
  const channel = z.object({ task: z.string() }).parse((await x.call("POST", "/api/agents/:key/chat", { params: { key: "helper" }, input: { body: "hi" } })).body).task;
  const listed = await chats(x, "helper");
  expect([listed.current, listed.currentRow?.task.id]).toEqual([channel, channel]);
  expect(listed.earlier.map((r) => r.task.id).sort()).toEqual([a, b].sort());
  // Another agent's chats are its own.
  expect((await chats(x, "chief-of-staff")).earlier).toEqual([]);
  // A chat is no entry on the Tasks boards.
  expect(JSON.stringify((await x.call("GET", "/api/board")).body)).not.toContain(a);
  // A turned-off teammate takes no new chat.
  await x.q("update core.agents set enabled = false where key = 'helper'");
  expect((await x.call("POST", "/api/chats", { input: { agent: "helper", text: "hello?" } })).body).toMatchObject({ code: "unknown_agent" });
});

test("a chat made for a Slack thread lists with a link back to the thread", async () => {
  const x = (w = await boardWorld());
  const agent = await x.agent("helper");
  const chat = await newChat(x, "helper", "Plan the offsite");
  await x.q("update core.tasks set conversation = $2, conversation_channel = 'C0TEAM', conversation_thread = '1712345678.123456', conversation_url = $3 where id = $1", [chat, "slack|acct|C0TEAM|1712345678.123456", "https://example.slack.com/archives/C0TEAM/p1712345678123456"]);
  const listed = await chats(x, "helper");
  expect(listed.earlier.find((r) => r.task.id === chat)?.link).toBe("https://example.slack.com/archives/C0TEAM/p1712345678123456");
  // The link says where it opens: the conversation's connection.
  expect(listed.earlier.find((r) => r.task.id === chat)?.source).toBe("slack");
  // A Board chat has no source conversation, so no link.
  expect(listed.earlier.find((r) => r.task.id === chat)?.current).toBe(false);
  expect((await chats(x, "helper")).earlier.filter((r) => r.link !== null)).toHaveLength(1);
  expect(agent).toBeTruthy();
});

test("an agent comment carries its agent key for identity-based faces", async () => {
  const x = (w = await boardWorld());
  const helper = await x.agent("helper");
  const chat = await newChat(x, "helper", "hi");
  await x.q("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, $3, 'external', 'reply')", [x.ws, chat, JSON.stringify({ kind: "agent", agent: helper })]);
  const read = z.object({ comments: z.array(z.object({ body: z.string(), author: z.object({ kind: z.string(), name: z.string(), key: z.string().optional() }) })) }).parse((await x.call("GET", "/api/tasks/:id", { params: { id: chat } })).body);
  expect(read.comments.find((c) => c.body === "reply")?.author).toMatchObject({ kind: "agent", name: "helper", key: "helper" });
});

test("chats are listed a page at a time, and a reassigned chat follows its agent", async () => {
  const x = (w = await boardWorld());
  await x.agent("helper");
  const other = await x.agent("other");
  const made = [await newChat(x, "helper", "one"), await newChat(x, "helper", "two"), await newChat(x, "helper", "three")];
  const page = async (offset: number, limit: number) => Listed.extend({ more: z.boolean() }).parse((await x.call("GET", "/api/agents/:key/chats", { params: { key: "helper" }, input: { offset, limit } })).body);
  const first = await page(0, 2);
  expect([first.earlier.length, first.more]).toEqual([2, true]);
  const second = await page(2, 2);
  expect([second.earlier.length, second.more]).toEqual([1, false]);
  expect([...first.earlier, ...second.earlier].map((r) => r.task.id).sort()).toEqual([...made].sort());

  // Reassigning a chat moves it to that agent's chats; to the owner it keeps its agent.
  await x.call("POST", "/api/tasks/:id/assign", { params: { id: made[0]! }, input: { to: other } });
  expect((await x.q("select chat_agent from core.tasks where id = $1", [made[0]]))[0]?.chat_agent).toBe(other);
  // A channel chat that moves leaves its old agent's pointer.
  const channel = z.object({ task: z.string() }).parse((await x.call("POST", "/api/agents/:key/chat", { params: { key: "helper" }, input: { body: "hi" } })).body).task;
  await x.call("POST", "/api/tasks/:id/assign", { params: { id: channel }, input: { to: other } });
  expect((await x.q("select chat_task from core.agents where key = 'helper'"))[0]?.chat_task).toBeNull();
  await x.call("POST", "/api/tasks/:id/assign", { params: { id: made[0]! }, input: { to: "me" } });
  expect((await x.q("select chat_agent from core.tasks where id = $1", [made[0]]))[0]?.chat_agent).toBe(other);
});

test("a thread chat does not move to an agent that already has that thread's chat", async () => {
  const x = (w = await boardWorld());
  const helper = await x.agent("helper");
  const other = await x.agent("other");
  const a = await newChat(x, "helper", "one");
  const b = await newChat(x, "other", "two");
  const thread = (id: string, key: string) =>
    x.q("update core.tasks set chat_agent = $2, conversation = $4, conversation_channel = 'C0TEAM', conversation_thread = $3 where id = $1", [id, key, "1712345678.123456", "slack|acct|C0TEAM|1712345678.123456"]);
  await thread(a, helper);
  await thread(b, other);
  // The unique index keeps one chat per conversation per agent: the move is refused, and neither chat changed.
  expect((await x.call("POST", "/api/tasks/:id/assign", { params: { id: a }, input: { to: other } })).body).toMatchObject({ code: "chat_taken" });
  expect((await x.q("select id, chat_agent from core.tasks where id = any($1::uuid[]) order by id", [[a, b]])).map((r) => r.chat_agent).sort()).toEqual([helper, other].sort());
});

test("starting a chat is once per request, and an open chat is no idle work", async () => {
  const x = (w = await boardWorld());
  await x.agent("helper");
  const request = crypto.randomUUID();
  const start = () => x.call("POST", "/api/chats", { input: { agent: "helper", text: "Plan the offsite", request } });
  const [first, again] = [await start(), await start()];
  expect(again.body).toEqual(first.body);
  expect((await x.q("select count(*)::int as n from core.tasks where chat_agent is not null"))[0]?.n).toBe(1);
  expect((await x.q("select count(*)::int as n from core.comments where body = 'Plan the offsite'"))[0]?.n).toBe(1);
  // Left open for hours, a chat is not idle work: Attention lists none.
  await x.settled(TaskId.parse(Made.parse(first.body).task));
  await x.q("update core.tasks set updated_at = now() - interval '5 hours' where chat_agent is not null");
  const agents = z.object({ attention: z.object({ idle: z.array(z.unknown()) }) }).parse((await x.call("GET", "/api/agents")).body);
  expect(agents.attention.idle).toEqual([]);
});

test("a settled chat leaves the active list and comes back when reopened", async () => {
  const x = (w = await boardWorld());
  await x.agent("helper");
  const chat = await newChat(x, "helper", "Plan the week");
  await x.settled(chat);
  const state = async () => (await chats(x, "helper")).earlier.find((r) => r.task.id === chat);
  expect(await state()).toMatchObject({ open: true, settled: false });

  expect((await x.call("POST", "/api/chats/:id/settle", { params: { id: chat }, input: { settled: true } })).body).toEqual({ settled: true });
  expect(await state()).toMatchObject({ settled: true });
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: chat } })).body).toMatchObject({ chat: { agent: { key: "helper" }, settled: true } });

  // A message sent twice with one request id is posted once.
  const request = crypto.randomUUID();
  const say = () => x.call("POST", "/api/tasks/:id/comments", { params: { id: chat }, input: { body: "ping", request } });
  const [first, again] = [await say(), await say()];
  expect(again.body).toEqual(first.body);
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1 and body = 'ping'", [chat]))[0]?.n).toBe(1);
  await x.call("POST", "/api/chats/:id/settle", { params: { id: chat }, input: { settled: true } });
  // Bringing it back by hand, and by saying something on it.
  expect((await x.call("POST", "/api/chats/:id/settle", { params: { id: chat }, input: { settled: false } })).body).toEqual({ settled: false });
  expect(await state()).toMatchObject({ settled: false });
  await x.call("POST", "/api/chats/:id/settle", { params: { id: chat }, input: { settled: true } });
  expect((await x.call("POST", "/api/tasks/:id/comments", { params: { id: chat }, input: { body: "one more thing" } })).status).toBe(200);
  expect(await state()).toMatchObject({ settled: false });

  // Only a chat settles; a task is closed.
  const task = await x.task(await x.agent("worker"), { title: "plain" });
  expect(await x.call("POST", "/api/chats/:id/settle", { params: { id: task }, input: { settled: true } })).toMatchObject({ status: 422, body: { code: "not_a_chat" } });
});

test("a side chat on a task is linked to it and visible from it", async () => {
  const x = (w = await boardWorld());
  const lead = await x.agent("chief-of-staff");
  const worker = await x.agent("worker");
  // The team's lead is the one agent that reports to no one: an unnamed side chat goes to it.
  await x.q("update core.agents set reports_to = $1 where id = $2", [lead, worker]);
  const task = await x.task(worker, { title: "Ship the report" });
  await x.settled(task);
  const thread = (await x.q("select count(*)::int as n from core.comments where task_id = $1", [task]))[0]?.n;
  const runs = (await x.attempts(task)).length;

  const side = Made.parse((await x.call("POST", "/api/tasks/:id/aside", { params: { id: task }, input: { text: "did it ship?" } })).body);
  // The same one on every ask.
  expect((await x.call("POST", "/api/tasks/:id/aside", { params: { id: task }, input: { text: "and the numbers?" } })).body).toMatchObject({ task: side.task });
  expect(await x.q("select aside_of, assignee_agent_id, chat_agent from core.tasks where id = $1", [side.task])).toEqual([{ aside_of: task, assignee_agent_id: lead, chat_agent: lead }]);
  expect((await x.q("select body from core.comments where task_id = $1 order by at", [side.task])).map((c) => c.body)).toEqual(["did it ship?", "and the numbers?"]);

  // Visible from the task, and the other way round.
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: task } })).body).toMatchObject({ aside: { id: side.task } });
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: side.task } })).body).toMatchObject({ asideOf: { id: task }, chat: { agent: { key: "chief-of-staff" } } });
  // It is no entry in the chief of staff's chats, and a side chat has none of its own.
  expect((await chats(x, "chief-of-staff")).earlier).toEqual([]);

  // Asking in it posts nothing on the task and does not run the task's agent.
  await x.settled(TaskId.parse(side.task));
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1", [task]))[0]?.n).toBe(thread);
  expect((await x.attempts(task)).length).toBe(runs);
});
