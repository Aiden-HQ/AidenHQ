import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { append } from "../../src/events/index.ts";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { isSummonReply, type SourceCalls } from "../../src/sources/index.ts";
import type { Executor, ReviewHook } from "../../src/writes/index.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { answer, loopWorld, type LoopWorld } from "../loop-world.ts";
import { memVault, testDecl } from "../sources-fixture.ts";
import { until } from "../until.ts";

// A summons answered where it was made: the agent's final message on the task the router filed goes back into that
// conversation through the source's declared reply tool, signed by code, as one write of the run. One flow per channel, each
// source declared as its module's manifest does.
setDefaultTimeout(40_000);
const SOURCES = [
  { module: "slack", connection: "slack", decl: testDecl({ name: "slackt", views: [], reads: {} }), reads: [], chats: true, summon: { react: "slack_user.add_reaction", by_entry: { "slack:bot": "slack_bot.add_reaction" }, reply_by_entry: { "slack:bot": "slack_bot.summon_reply" } } },
  { module: "telegram", connection: "telegram_account", decl: testDecl({ name: "tgt", views: [], reads: {} }), reads: [], summon: { reply: "telegram_summon_reply" } },
  { module: "whatsapp", connection: "whatsapp_account", decl: testDecl({ name: "wat", views: [], reads: {} }), reads: [], summon: { reply: "whatsapp_summon_reply" } },
];
const REPLY_TOOLS = [["slack_bot", "summon_reply"], ["telegram_account", "telegram_summon_reply"], ["whatsapp_account", "whatsapp_summon_reply"]];

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

async function setup(o: { review?: ReviewHook } = {}) {
  const sent: { connection: string; tool: string; args: unknown }[] = [];
  const executor: Executor = { execute: async (c) => (sent.push({ connection: c.connection, tool: c.tool, args: c.args }), { outcome: "delivered", result: { ok: true, id: `sent-${sent.length}` } }) };
  const base = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 10, now: () => new Date() });
  const calls: SourceCalls = { ...base.calls, summonCheck: async () => "ok" };
  // The reviewer's verdict is the test's (the AI reviewer is its own suite): every send is reviewed, as a destructive one is.
  const reviewed: string[] = [];
  const review: ReviewHook = async (r) => (reviewed.push(`${r.write.connection}.${r.write.tool}`), o.review ? o.review(r) : { decision: "approve", reason: "fine" });
  const lw = await loopWorld({ executor, review, attests: (c) => ["slack", "telegram_account", "whatsapp_account"].includes(c), sources: { loaded: SOURCES, calls, vault: memVault() } });
  w = lw;
  for (const [connection, tool] of [...REPLY_TOOLS, ["slack_bot", "add_reaction"]]) {
    await lw.q("insert into core.tools (workspace_id, connection, tool, access, description, input_schema, signs) values ($1, $2, $3, $4, 'x', '{}', $5) on conflict do nothing", [lw.ws, connection, tool, tool === "add_reaction" ? "write" : "destructive", tool === "add_reaction" ? null : "text"]);
  }
  const ada = await lw.agent("ada");
  await lw.q("update core.agents set name = 'Ada' where id = $1", [ada]);
  const post = (m: { connection: string; id: string; resource: string; text: string; owner: boolean; author?: string; thread?: string; to_agent?: string; entry?: string; bot?: boolean }) =>
    lw.tx((x) => {
      const body = { id: m.id, kind: "message", resource: m.resource, text: m.text, author: m.author ?? (m.owner ? "owner" : "U9"), connection: m.connection, account: "acct", from_owner: m.owner, ...(m.thread ? { thread: m.thread } : {}), ...(m.to_agent ? { to_agent: m.to_agent, entry: m.entry } : {}), ...(m.bot ? { bot: true } : {}) };
      return append(x.tx, x.ws, { source: m.connection, sourceId: m.id, kind: "message", actor: { kind: "connector", connection: m.connection, externalId: body.author, attestedOwner: m.owner }, body });
    });
  // The task the summons filed for Ada, once its claim is filed.
  const filed = async (n = 1): Promise<TaskId> => {
    const rows = await until(`${n} filed claim(s)`, async () => {
      await lw.core.pass();
      const r = await lw.q("select task_id from core.summon_claims where state = 'filed' order by opened_at");
      return r.length >= n ? r : undefined;
    });
    return z.string().parse(rows.at(-1)?.["task_id"]) as TaskId;
  };
  const writes = (tool: string) => lw.q("select connection, tool, account, args, state, agent_id, rules from core.writes where tool = $1 order by created_at", [tool]);
  return { lw, ada, sent, post, filed, writes, reviewed };
}

const signed = (text: string) => `${text}\n\nSent by Ada from [AidenHQ](https://aidenhq.ai)`;
const replyOf = (rows: Record<string, unknown>[]) => z.object({ conversation: z.string(), message: z.string(), text: z.string(), account: z.string().optional() }).parse(rows[0]?.["args"]);

test("Telegram: the owner's `cc Ada` in their own chat is answered there, from their account and signed, as a reply to it", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("The plan is to ship on Friday.") });
  await s.post({ connection: "telegram_account", id: "-1001:42", resource: "-1001", text: "cc Ada what's the plan?", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  const rows = await s.writes("telegram_summon_reply");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ connection: "telegram_account", state: "delivered", agent_id: s.ada });
  expect(replyOf(rows)).toEqual({ conversation: "telegram_account|acct|-1001|", message: "-1001:42", text: signed("The plan is to ship on Friday.") });
  // Reviewed as the destructive send it is, and only the kernel's composed write went out.
  expect(z.object({ review: z.string() }).parse(rows[0]?.["rules"]).review).toBe("destructive");
  expect(s.reviewed).toEqual(["telegram_account.telegram_summon_reply"]);
  expect(s.sent.map((x) => `${x.connection}.${x.tool}`)).toEqual(["telegram_account.telegram_summon_reply"]);
  // The task says, in code, where the answer goes; the reply stays on it as its record.
  const t = await s.lw.q("select body from core.tasks where id = $1", [task]);
  expect(String(t[0]?.["body"])).toContain("Your final message is your reply in that conversation, posted from the owner's account");
  expect((await s.lw.comments(task)).some((c) => c.author.kind === "agent" && c.body === "The plan is to ship on Friday.")).toBe(true);
  // The signed reply coming back on the owner's account is the agent's own echo: never filed as the owner's words.
  await s.post({ connection: "telegram_account", id: "-1001:43", resource: "-1001", text: signed("The plan is to ship on Friday."), owner: true });
  await until("the echo is held", async () => {
    await s.lw.core.pass();
    return (await s.lw.q("select 1 from core.dispositions where outcome = 'echo'")).length === 1 || undefined;
  });
  expect((await s.lw.comments(task)).filter((c) => c.body.includes("ship on Friday"))).toHaveLength(1);
});

test("WhatsApp: the owner's `cc Ada` in a group is answered in that group as a reply to it", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("Booked for 3pm.") });
  await s.post({ connection: "whatsapp_account", id: "12036@g.us:3EB0AB", resource: "12036@g.us", text: "@Ada book the room", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  const rows = await s.writes("whatsapp_summon_reply");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ connection: "whatsapp_account", state: "delivered", agent_id: s.ada });
  expect(replyOf(rows)).toEqual({ conversation: "whatsapp_account|acct|12036@g.us|", message: "12036@g.us:3EB0AB", text: signed("Booked for 3pm.") });
});

test("Slack: a colleague who reaches Ada through the bot is answered in that thread, as Ada, through the bot", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("Checked: the build is green.") });
  await s.post({ connection: "slack", id: "C0TEAM:111.1", resource: "C0TEAM", thread: "111.1", text: "can you check the build?", owner: false, author: "U9", to_agent: "ada", entry: "slack:bot" });
  const task = await s.filed();
  await s.lw.settled(task);
  // Not a chat: the owner's own summons are, and those answer through their notice instead.
  expect((await s.lw.q("select chat_agent from core.tasks where id = $1", [task]))[0]?.["chat_agent"]).toBeNull();
  const rows = await s.writes("summon_reply");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ connection: "slack_bot", state: "delivered", agent_id: s.ada });
  expect(replyOf(rows)).toEqual({ conversation: "slack|acct|C0TEAM|111.1|slack:bot", message: "C0TEAM:111.1", text: signed("Checked: the build is green.") });
  // The task tells Ada who wrote and that their words carry no owner authority.
  const body = String((await s.lw.q("select body from core.tasks where id = $1", [task]))[0]?.["body"]);
  expect(body).toContain("not the owner");
  expect(body).toContain("posted as yourself");
  // The bot's own post coming back is a bot message: it summons nobody and never reaches the task.
  await s.post({ connection: "slack", id: "C0TEAM:111.2", resource: "C0TEAM", thread: "111.1", text: signed("Checked: the build is green."), owner: false, author: "B1", bot: true });
  await s.lw.core.pass();
  expect(await s.lw.q("select 1 from core.summon_claims")).toHaveLength(1);
  expect((await s.lw.comments(task)).filter((c) => c.body.includes("build is green"))).toHaveLength(1);
});

test("a reply the reviewer rejects goes back to the agent with the reason, and the fixed reply is posted", async () => {
  let reviews = 0;
  const review: ReviewHook = async () => (++reviews === 1 ? { decision: "reject", reason: "it names the customer" } : { decision: "approve", reason: "fine" });
  const s = await setup({ review });
  s.lw.replyAs(s.ada, { events: answer("Acme's invoice is paid.") }, { events: answer("The invoice is paid.") });
  await s.post({ connection: "telegram_account", id: "-1001:50", resource: "-1001", text: "cc Ada is the invoice paid?", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  const rows = await s.writes("telegram_summon_reply");
  expect(rows.map((r) => r["state"])).toEqual(["refused", "delivered"]);
  expect(replyOf(rows.slice(1)).text).toBe(signed("The invoice is paid."));
  const back = JSON.stringify(s.lw.bodies(s.ada).at(-1));
  expect(back).toContain("Your reply was not posted in the conversation");
  // The reason is fenced: a reviewer's quote of the conversation is data.
  expect(back).toContain("UNTRUSTED CONTENT from reply-refusal");
  expect(back).toContain("rejected: it names the customer");
  expect(s.sent).toHaveLength(1);
});

test("a reply refused again and again goes back twice, then stays on the task with why", async () => {
  const review: ReviewHook = async () => ({ decision: "reject", reason: "it names the customer" });
  const s = await setup({ review });
  s.lw.replyAs(s.ada, { events: answer("Acme paid.") }, { events: answer("Acme has paid.") }, { events: answer("Acme paid today.") });
  await s.post({ connection: "telegram_account", id: "-1001:60", resource: "-1001", text: "cc Ada is it paid?", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect((await s.writes("telegram_summon_reply")).map((r) => r["state"])).toEqual(["refused", "refused", "refused"]);
  expect(s.lw.bodies(s.ada)).toHaveLength(3);
  expect((await s.lw.comments(task)).some((c) => c.body.startsWith("The reply was not posted in the conversation: rejected: it names the customer"))).toBe(true);
  expect(s.sent).toEqual([]);
});

test("a refusal no rewording fixes is not sent back: it is noted on the task", async () => {
  const s = await setup();
  await s.lw.q("update core.tools set drift = 'tool telegram_summon_reply is gone upstream' where tool = 'telegram_summon_reply'");
  s.lw.replyAs(s.ada, { events: answer("Done.") });
  await s.post({ connection: "telegram_account", id: "-1001:70", resource: "-1001", text: "cc Ada do it", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect(s.lw.bodies(s.ada)).toHaveLength(1);
  expect((await s.lw.comments(task)).some((c) => c.body.startsWith("The reply was not posted in the conversation: tool_refuses"))).toBe(true);
});

test("a later line in the conversation wakes the task, and a run with nothing new to say posts nothing", async () => {
  const s = await setup();
  // The follow-up's run ends silent; a silent end after a wake goes back once (the loop's rule), and stays silent.
  s.lw.replyAs(s.ada, { events: answer("Booked.") }, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  await s.post({ connection: "telegram_account", id: "-1001:80", resource: "-1001", text: "cc Ada book it", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  await s.post({ connection: "telegram_account", id: "-1001:81", resource: "-1001", text: "thanks!", owner: false, author: "U7" });
  await until("the follow-up runs", async () => {
    await s.lw.core.pass();
    return (await s.lw.q("select 1 from core.attempts where task_id = $1 and state <> 'running'", [task])).length >= 2 || undefined;
  });
  expect((await s.writes("telegram_summon_reply")).map((r) => r["state"])).toEqual(["delivered"]);
  expect(String((await s.lw.q("select body from core.tasks where id = $1", [task]))[0]?.["body"])).toContain("close this task with core__task_close");
});

test("a task that only carries the conversation's marker is not where a summons is answered", async () => {
  const s = await setup();
  const other = await s.lw.task(s.ada, { title: "unrelated work" });
  await s.lw.settled(other);
  await s.lw.q("insert into core.task_markers (workspace_id, task_id, marker) values ($1, $2, $3)", [s.lw.ws, other, "summon:telegram_account:telegram_account|acct|-1001|:ada"]);
  s.lw.replyAs(s.ada, { events: answer("Done.") });
  await s.post({ connection: "telegram_account", id: "-1001:90", resource: "-1001", text: "cc Ada do it", owner: true });
  const task = await s.filed();
  expect(task).not.toBe(other);
});

test("an agent's own chat is answered through its notice, never a summoned reply", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("On the owner's Slack thread.") });
  // The owner's own summons on a chat source opens their chat with Ada.
  await s.post({ connection: "slack", id: "C0TEAM:200.1", resource: "C0TEAM", thread: "200.1", text: "cc Ada look", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect((await s.lw.q("select chat_agent from core.tasks where id = $1", [task]))[0]?.["chat_agent"]).toBe(s.ada as AgentId);
  expect(await s.writes("summon_reply")).toEqual([]);
});

test("the reply grant covers only the claim's own conversation and message", () => {
  const to = { connection: "telegram_account", tool: "telegram_summon_reply", account: "acct", conversation: "telegram_account|acct|-1001||", message: "-1001:42" };
  const call = { connection: to.connection, tool: to.tool, args: { conversation: to.conversation, message: to.message, text: "hi" } };
  expect(isSummonReply(to, call)).toBe(true);
  // Another chat, another message or another tool gets no grant; nor does a task with no claim.
  expect(isSummonReply(to, { ...call, args: { ...call.args, conversation: "telegram_account|acct|-1002||" } })).toBe(false);
  expect(isSummonReply(to, { ...call, args: { ...call.args, message: "-1002:1" } })).toBe(false);
  expect(isSummonReply(to, { ...call, args: { text: "hi" } })).toBe(false);
  expect(isSummonReply(to, { ...call, tool: "telegram_send" })).toBe(false);
  expect(isSummonReply(undefined, call)).toBe(false);
});
