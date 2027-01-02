import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { TaskId } from "../../src/kinds/index.ts";
import { boardWorld, type BoardWorld } from "../board-world.ts";

// The Board's chat routes: several chats per agent, listed newest first, and the side chat beside a task.

let w: BoardWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const Made = z.object({ identifier: z.string(), task: z.string(), comment: z.string() });
const Row = z.object({ task: z.object({ id: z.string() }), standing: z.boolean(), at: z.string(), link: z.string().nullable(), source: z.string().nullable() });
const Listed = z.object({ rows: z.array(Row), more: z.boolean() });
const chats = async (x: BoardWorld, key: string, input?: { offset?: number; limit?: number }) => Listed.parse((await x.call("GET", "/api/agents/:key/chats", { params: { key }, ...(input ? { input } : {}) })).body);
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
  expect((await chats(x, "helper")).rows.map((r) => r.standing)).toEqual([false, false]);
  const channel = z.object({ task: z.string() }).parse((await x.call("POST", "/api/agents/:key/chat", { params: { key: "helper" }, input: { body: "hi" } })).body).task;
  const listed = await chats(x, "helper");
  expect(listed.rows.map((r) => [r.task.id, r.standing])).toEqual([[channel, true], [b, false], [a, false]]);
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: channel } })).body).toMatchObject({ chat: { agent: { key: "helper" }, standing: true } });
  expect((await x.call("GET", "/api/tasks/:id", { params: { id: a } })).body).toMatchObject({ chat: { standing: false } });
  // Another agent's chats are its own.
  expect((await chats(x, "chief-of-staff")).rows).toEqual([]);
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
  expect(listed.rows.find((r) => r.task.id === chat)?.link).toBe("https://example.slack.com/archives/C0TEAM/p1712345678123456");
  // The link says where it opens: the conversation's connection.
  expect(listed.rows.find((r) => r.task.id === chat)?.source).toBe("slack");
  // A Board chat has no source conversation, so no link.
  expect(listed.rows.find((r) => r.task.id === chat)?.standing).toBe(false);
  expect((await chats(x, "helper")).rows.filter((r) => r.link !== null)).toHaveLength(1);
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

test("chats are listed by their last word, a page at a time, and a reassigned chat follows its agent", async () => {
  const x = (w = await boardWorld());
  await x.agent("helper");
  const other = await x.agent("other");
  const made = [await newChat(x, "helper", "one"), await newChat(x, "helper", "two"), await newChat(x, "helper", "three")];
  // Made long ago and never written in: its creation time places it, last.
  const silent = await newChat(x, "helper", "silent");
  await x.settled(silent);
  await x.q("delete from core.inputs where task_id = $1", [silent]);
  await x.q("delete from core.comments where task_id = $1", [silent]);
  await x.q("update core.tasks set created_at = now() - interval '1 day' where id = $1", [silent]);
  await x.call("POST", "/api/tasks/:id/comments", { params: { id: made[0]! }, input: { body: "one more thing" } });
  const first = await chats(x, "helper", { limit: 2 });
  expect([first.rows.map((r) => r.task.id), first.more]).toEqual([[made[0]!, made[2]!], true]);
  const second = await chats(x, "helper", { offset: 2, limit: 2 });
  expect([second.rows.map((r) => r.task.id), second.more]).toEqual([[made[1]!, silent], false]);
  // Ten to a page unless asked otherwise.
  for (let n = 0; n < 7; n++) await newChat(x, "helper", `more ${n}`);
  const page = await chats(x, "helper");
  expect([page.rows.length, page.more]).toEqual([10, true]);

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

test("a first chat message's files are stored with the chat, and a resent request never duplicates them", async () => {
  const x = (w = await boardWorld());
  await x.agent("helper");
  await x.agent("other");
  const request = crypto.randomUUID();
  const input = { agent: "helper", text: "what is in this image?", request, files: [{ name: "shot.png", mime: "image/png", data: Buffer.from("png").toString("base64") }] };
  const first = await x.call("POST", "/api/chats", { input });
  expect(first.status).toBe(200);
  const made = Made.parse(first.body);
  expect(await x.q("select task_id, name, mime, octet_length(bytes) as size from core.attachments where task_id = $1", [made.task])).toEqual([
    { task_id: made.task, name: "shot.png", mime: "image/png", size: 3 },
  ]);
  const again = await x.call("POST", "/api/chats", { input });
  expect(again.body).toEqual(first.body);
  expect((await x.q("select count(*)::int as n from core.tasks where chat_agent is not null"))[0]?.n).toBe(1);
  expect((await x.q("select count(*)::int as n from core.comments where body = 'what is in this image?'"))[0]?.n).toBe(1);
  expect((await x.q("select count(*)::int as n from core.attachments where task_id = $1", [made.task]))[0]?.n).toBe(1);
  // The same request id with different files is a conflict, never a silent reuse of the earlier result.
  const changed = await x.call("POST", "/api/chats", {
    input: { ...input, files: [{ name: "other.png", mime: "image/png", data: Buffer.from("other").toString("base64") }] },
  });
  expect(changed.status).toBe(409);
  expect(changed.body).toMatchObject({ code: "duplicate" });
  expect(await x.q("select name from core.attachments where task_id = $1", [made.task])).toEqual([{ name: "shot.png" }]);
  // Another teammate under the same request id is also a different payload.
  const other = await x.call("POST", "/api/chats", { input: { ...input, agent: "other" } });
  expect(other.status).toBe(409);
  expect((await x.q("select count(*)::int as n from core.tasks where chat_agent is not null"))[0]?.n).toBe(1);
  // An empty file is refused before a chat is made.
  const bad = await x.call("POST", "/api/chats", { input: { agent: "helper", text: "no file", files: [{ name: "empty.txt", mime: "text/plain", data: "" }] } });
  expect(bad.body).toMatchObject({ code: "bad_file" });
  expect((await x.q("select count(*)::int as n from core.tasks where chat_agent is not null"))[0]?.n).toBe(1);
});

test("a message sent twice with one request id is posted once", async () => {
  const x = (w = await boardWorld());
  await x.agent("helper");
  const chat = await newChat(x, "helper", "Plan the week");
  await x.settled(chat);
  const request = crypto.randomUUID();
  const say = () => x.call("POST", "/api/tasks/:id/comments", { params: { id: chat }, input: { body: "ping", request } });
  const [first, again] = [await say(), await say()];
  expect(again.body).toEqual(first.body);
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1 and body = 'ping'", [chat]))[0]?.n).toBe(1);
});

test("a chat request recorded before payload fingerprints still replays only its own payload", async () => {
  const x = (w = await boardWorld());
  await x.agent("helper");
  await x.agent("other");
  const request = crypto.randomUUID();
  const input = { agent: "helper", text: "From before the upgrade", request };
  const first = await x.call("POST", "/api/chats", { input });
  expect(first.status).toBe(200);
  await x.q("update core.effects set work_item = $2 where workspace_id = $1 and effect_key = $2", [x.ws, `chat.start:${request}`]);
  // A changed replay is refused before the fingerprint is adopted, never answered with the old chat.
  expect((await x.call("POST", "/api/chats", { input: { ...input, text: "Different words" } })).status).toBe(409);
  expect((await x.call("POST", "/api/chats", { input: { ...input, agent: "other" } })).status).toBe(409);
  expect((await x.q("select count(*)::int as n from core.tasks where chat_agent is not null"))[0]?.n).toBe(1);
  const again = await x.call("POST", "/api/chats", { input });
  expect(again.body).toEqual(first.body);
  expect((await x.q("select count(*)::int as n from core.tasks where chat_agent is not null"))[0]?.n).toBe(1);
  // The replayed request adopts the payload fingerprint, so a later change under the same id is refused.
  const changed = await x.call("POST", "/api/chats", { input: { ...input, text: "Different words" } });
  expect(changed.status).toBe(409);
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
  expect((await chats(x, "chief-of-staff")).rows).toEqual([]);

  // Asking in it posts nothing on the task and does not run the task's agent.
  await x.settled(TaskId.parse(side.task));
  expect((await x.q("select count(*)::int as n from core.comments where task_id = $1", [task]))[0]?.n).toBe(thread);
  expect((await x.attempts(task)).length).toBe(runs);
});
