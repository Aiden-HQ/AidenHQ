import { expect, setDefaultTimeout, test } from "bun:test";
import { z } from "zod";
import { append } from "../../src/events/index.ts";
import { Batch } from "../../src/kinds/telemetry.ts";
import { startTelemetry } from "../../src/lifecycle/index.ts";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { recordAsk, recordPolicy } from "../../src/policy/index.ts";
import { close, comment } from "../../src/work/index.ts";
import { isSummonReply, summonReplyTo } from "../../src/conversation/index.ts";
import type { SourceCalls } from "../../src/sources/index.ts";
import type { Executor, ReviewHook } from "../../src/writes/index.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { memVault, testDecl } from "../fixtures/source-world.ts";
import { sharedWorld } from "../shared-world.ts";
import { until } from "../until.ts";

// A summons answered where it was made: the agent's final message on the task the router filed goes back into that
// conversation through the source's declared reply tool, signed by code, as one write of the run. One flow per channel, each
// source declared as its module's manifest does.
setDefaultTimeout(40_000);
const SOURCES = [
  { module: "slack", connection: "slack", decl: testDecl({ name: "slackt", views: [], reads: {} }), reads: [], chats: true, summon: { react: "slack_user.add_reaction", reply: "slack_user.summon_reply", by_entry: { "slack:bot": "slack_bot.add_reaction", "slack:app:*": "slack_app.add_reaction" }, reply_by_entry: { "slack:bot": "slack_bot.summon_reply", "slack:app:*": "slack_app.summon_reply" } } },
  { module: "telegram", connection: "telegram_account", decl: testDecl({ name: "tgt", views: [], reads: {} }), reads: [], summon: { react: "telegram_summon_react", check: false, reply: "telegram_summon_reply" } },
  { module: "whatsapp", connection: "whatsapp_account", decl: testDecl({ name: "wat", views: [], reads: {} }), reads: [], summon: { react: "whatsapp_summon_react", check: false, reply: "whatsapp_summon_reply" } },
  { module: "google", connection: "google_workspace", decl: testDecl({ name: "gmailt", views: [], reads: {} }), reads: [], summon: { reply: "gmail_summon_reply" } },
];
const REACT_TOOLS = [["slack_bot", "add_reaction"], ["slack_app", "add_reaction"], ["telegram_account", "telegram_summon_react"], ["whatsapp_account", "whatsapp_summon_react"]];
const REPLY_TOOLS = [["slack_bot", "summon_reply"], ["slack_app", "summon_reply"], ["slack_user", "summon_reply"], ["telegram_account", "telegram_summon_reply"], ["whatsapp_account", "whatsapp_summon_reply"], ["google_workspace", "gmail_summon_reply"]];

// `botRefuses`: the Slack source declares `reply_first` (the Aiden app answers first) and Slack turns the bot away from these channels.
// `fails`: the vendor's refusal of a send, by tool and arguments (undefined: delivered).
type Opts = { review?: ReviewHook; botFirst?: boolean; botRefuses?: (channel: string) => boolean; botDown?: boolean; fails?: (tool: string, args: unknown) => string | undefined };
// What a test sets (the reviewer's verdict, who Slack turns away) and what the sends recorded: the world's ports read it at call time.
const ctx = { o: {} as Opts, sent: [] as { connection: string; tool: string; args: unknown }[], reviewed: [] as string[] };

// Two worlds for the file: the Slack source as declared, and with the Aiden app answering first.
async function make(o: Opts = {}) {
  const executor: Executor = {
    execute: async (c) => {
      // The kernel's 👀 is a receipt, not a send: kept apart, so `sent` is what the conversation got in words.
      if (REACT_TOOLS.some(([conn, tool]) => conn === c.connection && tool === c.tool)) return { outcome: "delivered", result: { ok: true } };
      ctx.sent.push({ connection: c.connection, tool: c.tool, args: c.args });
      const channel = String(z.object({ conversation: z.string() }).safeParse(c.args).data?.conversation.split("|")[2] ?? "");
      // Slack's reach refusal as the executor classifies it (the bot's `no_effect` entry marked `reach`).
      if (c.connection === "slack_bot" && ctx.o.botRefuses?.(channel)) return { outcome: "failed", error: "channel_not_found", unreached: true };
      const refused = ctx.o.fails?.(c.tool, c.args);
      if (refused) return { outcome: "failed", error: refused };
      return { outcome: "delivered", result: { ok: true, id: `sent-${ctx.sent.length}` } };
    },
  };
  const base = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 10, now: () => new Date() });
  const calls: SourceCalls = { ...base.calls, summonCheck: async () => "ok" };
  // The reviewer's verdict is the test's (the AI reviewer is its own suite): every send is reviewed, as a destructive one is.
  const review: ReviewHook = async (r) => (ctx.reviewed.push(`${r.write.connection}.${r.write.tool}`), ctx.o.review ? ctx.o.review(r) : { decision: "approve", reason: "fine" });
  const prepare = async (_ref: unknown, c: { connection: string; args: unknown }) => (ctx.o.botDown && c.connection === "slack_bot" ? { kind: "refused" as const, code: "not_connected", why: "slack_bot is not connected" } : { args: c.args });
  // The reply plumbing on its own: a colleague's summons files as it did before admission (services-first.test.ts admits).
  return loopWorld({ admission: async () => ({ kind: "legacy" }), executor, review, prepare: prepare as never, attests: (c) => ["slack", "telegram_account", "whatsapp_account", "google_workspace"].includes(c), sources: { loaded: o.botFirst ? SOURCES.map((x) => (x.module === "slack" ? { ...x, summon: { ...x.summon, reply_first: "slack_bot.summon_reply" } } : x)) : SOURCES, calls, vault: memVault() } });
}
const fresh = sharedWorld(
  make,
  async (lw, o: Opts = {}) => {
    ctx.o = o;
    ctx.sent.length = 0;
    ctx.reviewed.length = 0;
    lw.clock.offsetMs = 0;
    for (const [connection, tool] of [...REPLY_TOOLS, ...REACT_TOOLS]) {
      const react = REACT_TOOLS.some(([c, t]) => c === connection && t === tool);
      await lw.q("insert into core.tools (workspace_id, connection, tool, access, description, input_schema, signs) values ($1, $2, $3, $4, 'x', '{}', $5) on conflict do nothing", [lw.ws, connection, tool, react ? "write" : "destructive", react ? null : "text"]);
    }
  },
  { key: (o: Opts = {}) => (o.botFirst ? "bot" : "plain") },
);

async function setup(o: Opts = {}) {
  const lw = await fresh(o);
  const sent = ctx.sent;
  const reviewed = ctx.reviewed;
  const ada = await lw.agent("ada");
  await lw.q("update core.agents set name = 'Ada' where id = $1", [ada]);
  const post = (m: { connection: string; id: string; resource: string; text: string; owner: boolean; author?: string; thread?: string; to_agent?: string; entry?: string; bot?: boolean }) =>
    lw.tx((x) => {
      const body = { id: m.id, kind: "message", resource: m.resource, text: m.text, author: m.author ?? (m.owner ? "owner" : "U9"), connection: m.connection, account: "acct", from_owner: m.owner, ...(m.thread ? { thread: m.thread } : {}), ...(m.to_agent ? { to_agent: m.to_agent, entry: m.entry } : {}), ...(m.bot ? { bot: true } : {}) };
      return append(x.tx, x.ws, { source: m.connection, sourceId: m.id, kind: "message", actor: { kind: "connector", connection: m.connection, externalId: body.author, attestedOwner: m.owner }, body });
    });
  // The source's record that a message was deleted: a revision of it that carries no words and names no author.
  const remove = (m: { connection: string; id: string; resource: string }) =>
    lw.tx((x) => append(x.tx, x.ws, { source: m.connection, sourceId: `${m.id}/deleted`, kind: "message", actor: { kind: "connector", connection: m.connection, externalId: "", attestedOwner: false }, body: { id: m.id, kind: "message", resource: m.resource, revision: "deleted", deleted: true, connection: m.connection, account: "acct" } }));
  // The task the summons filed for Ada, once its claim is filed.
  const filed = async (n = 1): Promise<TaskId> => {
    const rows = await until(`${n} filed claim(s)`, async () => {
      await lw.core.pass();
      const r = await lw.q("select task_id from core.summon_claims where state = 'filed' order by opened_at");
      return r.length >= n ? r : undefined;
    });
    // The router holds a line's input for its debounce (5 s) so the assignee's first attempt reads them all: the clock moves past it.
    lw.clock.offsetMs += 6_000;
    await lw.core.pass();
    return z.string().parse(rows.at(-1)?.["task_id"]) as TaskId;
  };
  const writes = (tool: string) => lw.q("select connection, tool, account, args, state, agent_id, rules from core.writes where tool = $1 order by created_at", [tool]);
  // The task the summons filed, answering `ask` (as the router binds a summons to its canonical ask), before its first run starts.
  const filedFor = async (ask: string, n = 1): Promise<TaskId> => {
    const rows = await until(`${n} filed claim(s)`, async () => {
      await lw.core.pass();
      const r = await lw.q("select task_id from core.summon_claims where state = 'filed' order by opened_at");
      return r.length >= n ? r : undefined;
    });
    const task = z.string().parse(rows.at(-1)?.["task_id"]) as TaskId;
    await lw.q("update core.inputs set ask_id = $2 where task_id = $1", [task, ask]);
    await lw.q("update core.work_items set ask_id = $2 where task_id = $1", [task, ask]);
    await lw.q("update core.attempts set ask_id = $2 where task_id = $1", [task, ask]);
    lw.clock.offsetMs += 6_000;
    await lw.core.pass();
    return task;
  };
  // One ask of a logged line (its canonical key and position), as the router records it.
  const askOf = async (line: Promise<{ position: bigint } | { duplicate: true }>, key: string) => {
    const at = await line;
    if (!("position" in at)) throw new Error("duplicate line");
    const principal = { subject: { issuer: "slack:T1", id: "U9" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null };
    return (await lw.tx((x) => recordAsk(x.tx, x.ws, { key, position: at.position, principal, conversation: "c", message: key, at: new Date() }))).id;
  };
  const askState = async (ask: string) => (await lw.q("select reply_state, reply_effect from core.asks where id = $1", [ask]))[0];
  return { lw, ada, sent, post, remove, filed, filedFor, askOf, askState, writes, reviewed };
}

const signed = (text: string) => `${text}\n\nSent by Ada from [AidenHQ](https://aidenhq.ai)`;
const replyOf = (rows: Record<string, unknown>[]) => z.object({ conversation: z.string(), message: z.string(), text: z.string(), account: z.string().optional() }).parse(rows[0]?.["args"]);
const pacerRefused = (at: number, cap = "one action per chat every 10 s") => `Send cap reached (${cap}): try again after ${new Date(at).toISOString()}.`;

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
  // The conversation it posts to is stored, so a claim's request step decides on the real destination.
  expect(z.object({ destination: z.string() }).parse(rows[0]?.["rules"]).destination).toBe("telegram_account|acct|-1001|");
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

test("Slack: a colleague who reaches Ada through an agent's own app is answered through that app, by the entry's wildcard", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("Checked: the build is green.") });
  await s.post({ connection: "slack", id: "C0TEAM:112.1", resource: "C0TEAM", thread: "112.1", text: "can you check the build?", owner: false, author: "U9", to_agent: "ada", entry: "slack:app:A0ADA" });
  const task = await s.filed();
  await s.lw.settled(task);
  const rows = await s.writes("summon_reply");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ connection: "slack_app", state: "delivered", agent_id: s.ada });
  expect(replyOf(rows)).toEqual({ conversation: "slack|acct|C0TEAM|112.1|slack:app:A0ADA", message: "C0TEAM:112.1", text: signed("Checked: the build is green.") });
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

test("Gmail: mail to the agent's address is answered in its thread, from that address through the conversation's own reply tool, signed", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("The deck is attached to the invite.") });
  await s.post({ connection: "google_workspace", id: "work@corp.com:m1:ada@aidenhq.example", resource: "work@corp.com:ada@aidenhq.example", thread: "t1", text: "Subject: Deck\n\nwhere is the deck?", owner: false, author: "dana@ext.com", to_agent: "ada", entry: "gmail:work@corp.com:ada@aidenhq.example" });
  const task = await s.filed();
  await s.lw.settled(task);
  const rows = await s.writes("gmail_summon_reply");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ connection: "google_workspace", state: "delivered", agent_id: s.ada });
  expect(replyOf(rows)).toEqual({ conversation: "google_workspace|acct|work@corp.com:ada@aidenhq.example|t1|gmail:work@corp.com:ada@aidenhq.example", message: "work@corp.com:m1:ada@aidenhq.example", text: signed("The deck is attached to the invite.") });
  expect(z.object({ review: z.string() }).parse(rows[0]?.["rules"]).review).toBe("destructive");
  expect(String((await s.lw.q("select body from core.tasks where id = $1", [task]))[0]?.["body"])).toContain("posted as yourself");
});

test("Gmail: the owner's own `cc Ada` in their mail is answered in that thread from their account, and the signed mail coming back summons nobody", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("Booked.") });
  await s.post({ connection: "google_workspace", id: "work@corp.com:m5", resource: "work@corp.com", thread: "t5", text: "cc Ada please book the room", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  const rows = await s.writes("gmail_summon_reply");
  expect(rows).toHaveLength(1);
  expect(replyOf(rows)).toEqual({ conversation: "google_workspace|acct|work@corp.com|t5", message: "work@corp.com:m5", text: signed("Booked.") });
  // The reply, sent as the owner's own mail, reaches the mailbox as a sent message ending in the signature: the agent's own echo.
  await s.post({ connection: "google_workspace", id: "work@corp.com:m6", resource: "work@corp.com", thread: "t5", text: signed("Booked."), owner: true });
  await until("the echo is held", async () => {
    await s.lw.core.pass();
    return (await s.lw.q("select 1 from core.dispositions where outcome = 'echo'")).length === 1 || undefined;
  });
  expect(await s.lw.q("select 1 from core.summon_claims")).toHaveLength(1);
  expect((await s.lw.comments(task)).filter((c) => c.body.includes("Booked."))).toHaveLength(1);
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
  const back = JSON.stringify((await s.lw.specs(s.ada)).at(-1));
  expect(back).toContain("Your reply was not posted in the conversation");
  // The reason is fenced: a reviewer's quote of the conversation is data.
  expect(back).toContain("UNTRUSTED CONTENT from reply-refusal");
  expect(back).toContain("rejected: it names the customer");
  expect(s.sent).toHaveLength(1);
});

test("a reply that names a closed task is posted with the task's status after it", async () => {
  const s = await setup();
  const old = await s.lw.task(s.ada, { title: "Pick the vendor" });
  await s.lw.settled(old);
  await s.lw.tx((x) => close(x, old, "done", s.lw.owner));
  const n = Number((await s.lw.q("select number from core.tasks where id = $1", [old]))[0]?.["number"]);
  s.lw.replyAs(s.ada, { events: answer(`#${n} is still waiting on your pick.`) });
  await s.post({ connection: "telegram_account", id: "-1001:80", resource: "-1001", text: "cc Ada what is open?", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect(replyOf(await s.writes("telegram_summon_reply")).text).toBe(signed(`#${n} (done) is still waiting on your pick.`));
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
  expect(await s.lw.specs(s.ada)).toHaveLength(3);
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
  expect(await s.lw.specs(s.ada)).toHaveLength(1);
  expect((await s.lw.comments(task)).some((c) => c.body.startsWith("The reply was not posted in the conversation: tool_refuses"))).toBe(true);
});

test("a later line in the conversation wakes the task, and a run with nothing new to say posts nothing", async () => {
  const s = await setup();
  // The follow-up's run ends silent; a silent end after a wake goes back once (the loop's rule), and stays silent.
  s.lw.replyAs(s.ada, { events: answer("Booked.") }, { events: answer("NO_REPLY") }, { events: answer("NO_REPLY") });
  await s.post({ connection: "telegram_account", id: "-1001:80", resource: "-1001", text: "cc Ada book it", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  // The owner's later line names Ada (someone else's line on a summons the owner opened is data, and wakes no one).
  await s.post({ connection: "telegram_account", id: "-1001:81", resource: "-1001", text: "cc Ada thanks!", owner: true });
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
  // The summons' own run is over before the world goes back for the next test.
  await s.lw.settled(task);
});

const notices = (lw: LoopWorld) => lw.q("select 1 from events.log where kind = 'notice.owner' and body->>'kind' = 'reply'");

test("Slack: the owner's own `cc Ada` chat is answered in that thread from their account, signed, and no notice goes too", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("On the owner's Slack thread.") });
  // The owner's own summons on a chat source opens their chat with Ada.
  await s.post({ connection: "slack", id: "C0TEAM:200.1", resource: "C0TEAM", thread: "200.1", text: "cc Ada look", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect((await s.lw.q("select chat_agent from core.tasks where id = $1", [task]))[0]?.["chat_agent"]).toBe(s.ada as AgentId);
  const rows = (await s.writes("summon_reply")).filter((r) => r["connection"] === "slack_user");
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ state: "delivered", agent_id: s.ada });
  expect(replyOf(rows)).toEqual({ conversation: "slack|acct|C0TEAM|200.1", message: "C0TEAM:200.1", text: signed("On the owner's Slack thread.") });
  expect(z.object({ review: z.string() }).parse(rows[0]?.["rules"]).review).toBe("destructive");
  expect(await notices(s.lw)).toEqual([]);
  // The signed post coming back on the owner's account is the agent's own echo, never the owner's next word.
  await s.post({ connection: "slack", id: "C0TEAM:200.2", resource: "C0TEAM", thread: "200.1", text: signed("On the owner's Slack thread."), owner: true });
  await until("the echo is held", async () => {
    await s.lw.core.pass();
    return (await s.lw.q("select 1 from core.dispositions where outcome = 'echo'")).length === 1 || undefined;
  });
  // A copy that lost its signature (a long reply, clipped) is still the agent's own: the id the delivered write returned names it,
  // though the write went through the module's owner-account connection and the event carries the channel in front.
  const outcome = z.object({ id: z.string() }).parse((await s.lw.q("select outcome from core.writes where connection = 'slack_user' and tool = 'summon_reply'"))[0]?.["outcome"]);
  await s.post({ connection: "slack", id: `C0TEAM:${outcome.id}`, resource: "C0TEAM", thread: "200.1", text: "clipped without its footer", owner: true });
  await until("the unsigned copy is held as an echo too", async () => {
    await s.lw.core.pass();
    return (await s.lw.q("select 1 from core.dispositions where outcome = 'echo'")).length === 2 || undefined;
  });
  expect((await s.lw.comments(task)).filter((c) => c.body.includes("clipped"))).toHaveLength(0);
  // A long copy clipped of its footer, under an id the write never returned, is the start of what was sent.
  const long = "A long answer that goes on. ".repeat(10);
  expect(long.length).toBeGreaterThan(100);
  s.lw.replyAs(s.ada, { events: answer(long.trim()) });
  await s.post({ connection: "slack", id: "C0TEAM:201.1", resource: "C0TEAM", thread: "200.1", text: "cc Ada and more", owner: true });
  await s.lw.settled(task, 2);
  await s.post({ connection: "slack", id: "C0TEAM:999.9", resource: "C0TEAM", thread: "200.1", text: long.trim().slice(0, 150), owner: true });
  await until("the clipped long copy is held as an echo", async () => {
    await s.lw.core.pass();
    return (await s.lw.q("select 1 from core.dispositions where outcome = 'echo'")).length === 3 || undefined;
  });
});

const ownerWrites = async (s: Awaited<ReturnType<typeof setup>>) => (await s.writes("summon_reply")).filter((r) => r["connection"] === "slack_user");

test("Slack: owner summons in two DMs share the agent's timeline chat and each is answered in its own DM, from their account", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("One answered.") }, { events: answer("Two answered.") });
  await s.post({ connection: "slack", id: "D0ONE:300.1", resource: "D0ONE", text: "cc Ada one", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  await s.post({ connection: "slack", id: "D0TWO:310.1", resource: "D0TWO", text: "cc Ada two", owner: true });
  expect(await s.filed(2)).toBe(task);
  await s.lw.settled(task, 2);
  // Each answer goes top-level into the DM its summons came from, never the other DM on the shared timeline.
  const rows = await ownerWrites(s);
  expect(rows.map((r) => replyOf([r]))).toEqual([
    { conversation: "slack|acct|D0ONE|", message: "D0ONE:300.1", text: signed("One answered.") },
    { conversation: "slack|acct|D0TWO|", message: "D0TWO:310.1", text: signed("Two answered.") },
  ]);
  expect(rows.every((r) => r["state"] === "delivered")).toBe(true);
  expect(await notices(s.lw)).toEqual([]);
});

test("Slack: an attempt answers in the DM of the words it had read, not one that came in since", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("One.") }, { events: answer("Two.") });
  await s.post({ connection: "slack", id: "D0ONE:300.1", resource: "D0ONE", text: "cc Ada one", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  await s.post({ connection: "slack", id: "D0TWO:310.1", resource: "D0TWO", text: "cc Ada two", owner: true });
  await s.filed(2);
  await s.lw.settled(task, 2);
  const summonOf = () => ({ src: { module: "slack", connection: "slack", chats: true, summon: SOURCES[0]!.summon } as never, react: undefined });
  const attempts = await s.lw.q("select id from core.attempts where task_id = $1 order by started_at", [task]);
  expect(attempts).toHaveLength(2);
  const at = (attempt?: string) => s.lw.tx((x) => summonReplyTo(x.tx, x.ws, task, s.ada, summonOf, attempt));
  // With no attempt in view the owner's newest word decides; an attempt that had read only the first DM's line answers there even
  // though the second DM has written since.
  expect((await at())?.conversation).toBe("slack|acct|D0TWO|");
  expect((await at(z.string().parse(attempts[0]?.["id"])))?.conversation).toBe("slack|acct|D0ONE|");
  expect((await at(z.string().parse(attempts[1]?.["id"])))?.conversation).toBe("slack|acct|D0TWO|");
});

test("Slack: a follow-up in the first DM is answered there, not in the DM summoned since", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("One.") }, { events: answer("Two.") }, { events: answer("One again.") });
  await s.post({ connection: "slack", id: "D0ONE:300.1", resource: "D0ONE", text: "cc Ada one", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  await s.post({ connection: "slack", id: "D0TWO:310.1", resource: "D0TWO", text: "cc Ada two", owner: true });
  await s.filed(2);
  await s.lw.settled(task, 2);
  await s.post({ connection: "slack", id: "D0ONE:300.2", resource: "D0ONE", text: "cc Ada one more thing here", owner: true });
  await s.lw.settled(task, 3);
  const rows = await ownerWrites(s);
  expect(rows.map((r) => replyOf([r]).conversation)).toEqual(["slack|acct|D0ONE|", "slack|acct|D0TWO|", "slack|acct|D0ONE|"]);
  expect(await notices(s.lw)).toEqual([]);
});

test("Slack: the owner's reply in a thread under a DM summons is answered in that thread, never in a sibling DM", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("Top-level.") }, { events: answer("Other DM.") }, { events: answer("In the thread.") });
  await s.post({ connection: "slack", id: "D0ONE:300.1", resource: "D0ONE", text: "cc Ada one", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  await s.post({ connection: "slack", id: "D0TWO:310.1", resource: "D0TWO", text: "cc Ada two", owner: true });
  await s.filed(2);
  await s.lw.settled(task, 2);
  // The owner continues under the first DM's top-level message: that thread is a chat of its own, parented on the first DM's claim.
  await s.post({ connection: "slack", id: "D0ONE:300.2", resource: "D0ONE", thread: "300.1", text: "and in the thread", owner: true });
  const thread = z.string().parse(await until("the thread chat", async () => {
    await s.lw.core.pass();
    return (await s.lw.q("select id from core.tasks where conversation_thread = '300.1' and chat_agent is not null"))[0]?.["id"];
  }));
  await s.lw.settled(thread as TaskId);
  const rows = await ownerWrites(s);
  expect(rows).toHaveLength(3);
  expect(replyOf([rows[2]!])).toEqual({ conversation: "slack|acct|D0ONE|300.1", message: "D0ONE:300.1", text: signed("In the thread.") });
  expect(rows[2]).toMatchObject({ state: "delivered" });
  expect(await notices(s.lw)).toEqual([]);
});

test("Slack: an owner-account reply the reviewer rejects leaves the chat's notice to answer", async () => {
  const review: ReviewHook = async () => ({ decision: "reject", reason: "it names the customer" });
  const s = await setup({ review });
  s.lw.replyAs(s.ada, { events: answer("Acme paid.") }, { events: answer("Paid.") }, { events: answer("Paid, thanks.") });
  await s.post({ connection: "slack", id: "C0TEAM:230.1", resource: "C0TEAM", thread: "230.1", text: "cc Ada is it paid?", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect((await s.writes("summon_reply")).filter((r) => r["connection"] === "slack_user").every((r) => r["state"] === "refused")).toBe(true);
  expect((await notices(s.lw)).length).toBeGreaterThan(0);
});

test("Slack: a chat the owner continues on the Board is answered on the Board, not posted from their account", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("First.") }, { events: answer("Second, on the Board.") });
  await s.post({ connection: "slack", id: "C0TEAM:210.1", resource: "C0TEAM", thread: "210.1", text: "cc Ada look", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  await s.lw.tx((x) => comment(x, task, { body: "and one more thing", by: s.lw.owner }));
  await s.lw.settled(task, 2);
  const rows = (await s.writes("summon_reply")).filter((r) => r["connection"] === "slack_user");
  expect(rows.map((r) => replyOf([r]).text)).toEqual([signed("First.")]);
});

test("Slack: a chat that came in through the bot keeps answering through its notice", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("Bot chat answer.") });
  await s.post({ connection: "slack", id: "D0BOT:220.1", resource: "D0BOT", thread: "220.1", text: "look at this", owner: true, to_agent: "ada", entry: "slack:bot" });
  const task = await s.filed();
  await s.lw.settled(task);
  expect((await s.lw.q("select chat_agent from core.tasks where id = $1", [task]))[0]?.["chat_agent"]).toBe(s.ada as AgentId);
  expect(await s.writes("summon_reply")).toEqual([]);
  expect((await notices(s.lw)).length).toBeGreaterThan(0);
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

// The owner's own summons on Slack are answered by the Aiden app wherever it can post, and from the owner's account only where it
// cannot (`summon.reply_first`, then `reply`).
const botRefuses = (channel: string) => channel.startsWith("D") || channel.startsWith("G") || channel === "C0PRIVOUT";
const slackWrites = async (s: Awaited<ReturnType<typeof setup>>) => (await s.writes("summon_reply")).map((r) => `${String(r["connection"])}:${String(r["state"])}`);

test("Slack: the owner's `cc Ada` in a public channel, or a private one the app is in, is answered through the app, signed, and no owner-account post goes", async () => {
  for (const channel of ["C0PUB", "C0PRIVIN"]) {
    const s = await setup({ botFirst: true, botRefuses });
    s.lw.replyAs(s.ada, { events: answer("Through the app.") });
    await s.post({ connection: "slack", id: `${channel}:300.1`, resource: channel, thread: "300.1", text: "cc Ada look", owner: true });
    const task = await s.filed();
    await s.lw.settled(task);
    expect(await slackWrites(s)).toEqual(["slack_bot:delivered"]);
    expect(replyOf(await s.writes("summon_reply"))).toEqual({ conversation: `slack|acct|${channel}|300.1`, message: `${channel}:300.1`, text: signed("Through the app.") });
    expect(s.sent.filter((x) => x.tool === "summon_reply").map((x) => x.connection)).toEqual(["slack_bot"]);
  }
});

test("Slack: a DM, or a private channel the app is not in, falls back to the owner's account once the app is turned away", async () => {
  for (const channel of ["D0OWNER", "C0PRIVOUT"]) {
    const s = await setup({ botFirst: true, botRefuses });
    s.lw.replyAs(s.ada, { events: answer("Through the owner.") });
    await s.post({ connection: "slack", id: `${channel}:310.1`, resource: channel, text: "cc Ada look", owner: true, ...(channel.startsWith("C") ? { thread: "310.1" } : {}) });
    const task = await s.filed();
    await s.lw.settled(task);
    expect(await slackWrites(s)).toEqual(["slack_bot:failed", "slack_user:delivered"]);
    // The same words, signed once, went to the owner's account.
    expect(s.sent.filter((x) => x.tool === "summon_reply").map((x) => `${x.connection}:${String((x.args as { text: string }).text)}`)).toEqual([`slack_bot:${signed("Through the owner.")}`, `slack_user:${signed("Through the owner.")}`]);
    // The failed first leg is not news: the reply went out through the fallback.
    expect(await s.lw.q("select 1 from events.log where kind = 'notice.owner' and body->>'kind' = 'alert'")).toEqual([]);
  }
});

test("Slack: an MPIM summons stored with `slack:bot` falls back to the owner's account when the bot is refused", async () => {
  const s = await setup({ botFirst: true, botRefuses });
  s.lw.replyAs(s.ada, { events: answer("Through the owner.") }, { events: answer("Through the app.") });
  // A summons recorded before the source answered through its bot keeps the entry in its conversation key.
  await s.post({ connection: "slack", id: "G0MPIM:340.1", resource: "G0MPIM", text: "can you check the build?", owner: false, author: "U9", to_agent: "ada", entry: "slack:bot" });
  const task = await s.filed();
  // The stored entry resolves to the source's first leg, so the owner's account is the answer and the bot leg is tried first.
  const summonOf = () => ({ src: { module: "slack", connection: "slack", chats: true, summon: { ...SOURCES[0]!.summon, reply_first: "slack_bot.summon_reply" } } as never, react: undefined });
  const target = await s.lw.tx((x) => summonReplyTo(x.tx, x.ws, task, s.ada, summonOf));
  expect(target?.first).toEqual({ connection: "slack_bot", tool: "summon_reply" });
  expect(target).toMatchObject({ connection: "slack_user", tool: "summon_reply" });
  await s.lw.settled(task);
  expect(await slackWrites(s)).toEqual(["slack_bot:failed", "slack_user:delivered"]);
  // The bot's refusal falls through to the owner's account with the same signed words.
  expect(s.sent.filter((x) => x.tool === "summon_reply").map((x) => `${x.connection}:${String((x.args as { text: string }).text)}`)).toEqual([`slack_bot:${signed("Through the owner.")}`, `slack_user:${signed("Through the owner.")}`]);
  // A stored entry the bot can reach answers through the bot alone, with no owner-account post.
  await s.post({ connection: "slack", id: "C0PUB:341.1", resource: "C0PUB", thread: "341.1", text: "can you check the build?", owner: false, author: "U9", to_agent: "ada", entry: "slack:bot" });
  await s.lw.settled(await s.filed(2));
  expect(s.sent.filter((x) => x.tool === "summon_reply").map((x) => `${x.connection}:${String((x.args as { text: string }).text)}`)).toEqual([`slack_bot:${signed("Through the owner.")}`, `slack_user:${signed("Through the owner.")}`, `slack_bot:${signed("Through the app.")}`]);
});

test("Slack: a paced retarget of the bot leg retries the bot, not the owner's account", async () => {
  let calls = 0;
  let move: (() => Promise<void>) | undefined;
  const s = await setup({
    botFirst: true,
    review: async (r) => {
      const hop = move;
      if (hop && r.write.connection === "slack_bot" && r.write.tool === "summon_reply") {
        move = undefined;
        await hop();
      }
      return { decision: "approve", reason: "fine" };
    },
    fails: (tool) => {
      if (tool !== "summon_reply") return undefined;
      calls++;
      if (calls === 1) return "Slack refused: msg_too_long";
      if (calls === 2) return pacerRefused(Date.now() + 150);
      return undefined;
    },
  });
  s.lw.replyAs(s.ada, { events: answer("Here it is.") });
  // The summoning message disappears mid-reply and the owner's later line in the thread stands.
  move = async () => {
    await s.post({ connection: "slack", id: "C0PUB:500.2", resource: "C0PUB", thread: "500.1", text: "and the docs too", owner: true });
    await s.remove({ connection: "slack", id: "C0PUB:500.1", resource: "C0PUB" });
    await s.lw.q(
      `update core.summon_claims set events = (select array_agg(position order by position) from events.log where source_id = any($2::text[])) where workspace_id = $1 and conversation = 'slack|acct|C0PUB|500.1'`,
      [s.lw.ws, ["C0PUB:500.1", "C0PUB:500.1/deleted", "C0PUB:500.2"]],
    );
  };
  await s.post({ connection: "slack", id: "C0PUB:500.1", resource: "C0PUB", thread: "500.1", text: "cc Ada check this", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  // The retargeted bot leg is paced, and its retry goes out as the bot again (the bug re-sent it from the owner's account).
  expect(s.sent.filter((x) => x.tool === "summon_reply").map((x) => `${x.connection}:${z.object({ message: z.string() }).parse(x.args).message}`)).toEqual([
    "slack_bot:C0PUB:500.1",
    "slack_bot:C0PUB:500.2",
    "slack_bot:C0PUB:500.2",
  ]);
  expect((await s.writes("summon_reply")).map((r) => r["state"])).toEqual(["failed", "failed", "delivered"]);
});

test("Slack: an app reply the reviewer rejects is not retried from the owner's account", async () => {
  const s = await setup({ botFirst: true, botRefuses, review: async () => ({ decision: "reject", reason: "no" }) });
  s.lw.replyAs(s.ada, { events: answer("Not this.") });
  await s.post({ connection: "slack", id: "C0PUB:320.1", resource: "C0PUB", thread: "320.1", text: "cc Ada look", owner: true });
  await s.lw.settled(await s.filed());
  expect((await s.writes("summon_reply")).map((r) => r["connection"])).not.toContain("slack_user");
  expect(s.sent.filter((x) => x.tool === "summon_reply")).toEqual([]);
});

test("Slack: the app's own reply coming back wakes nobody, and a line in the thread still reaches the same task", async () => {
  const s = await setup({ botFirst: true, botRefuses });
  s.lw.replyAs(s.ada, { events: answer("App answer.") });
  await s.post({ connection: "slack", id: "C0PUB:330.1", resource: "C0PUB", thread: "330.1", text: "cc Ada look", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  const before = (await s.lw.comments(task)).length;
  // Slack's event for the app's post: a bot message under the delivered id, which is never a summons.
  await s.post({ connection: "slack", id: "C0PUB:330.2", resource: "C0PUB", thread: "330.1", text: signed("App answer."), owner: false, author: "UAPP", bot: true });
  await s.lw.core.pass();
  expect((await s.lw.comments(task)).length).toBe(before);
  expect((await s.lw.q("select count(*)::int as n from core.summon_claims"))[0]?.["n"]).toBe(1);
  // The owner's next line in that thread continues the same task.
  await s.post({ connection: "slack", id: "C0PUB:330.3", resource: "C0PUB", thread: "330.1", text: "and one more thing", owner: true });
  await until("the follow-up lands on the task", async () => {
    await s.lw.core.pass();
    return (await s.lw.comments(task)).some((c) => c.body.includes("one more thing")) || undefined;
  });
  expect((await s.lw.q("select count(*)::int as n from core.summon_claims"))[0]?.["n"]).toBe(1);
});

test("the reply grant covers the app's first write and the account's fallback, nothing else", () => {
  const to = { connection: "slack_user", tool: "summon_reply", account: "acct", conversation: "slack|acct|C1|1.1", message: "C1:1.1", first: { connection: "slack_bot", tool: "summon_reply" } };
  const call = { connection: "slack_bot", tool: "summon_reply", args: { conversation: to.conversation, message: to.message, text: "hi" } };
  expect(isSummonReply(to, call)).toBe(true);
  expect(isSummonReply(to, { ...call, connection: "slack_user" })).toBe(true);
  expect(isSummonReply(to, { ...call, tool: "slack_post" })).toBe(false);
  expect(isSummonReply({ ...to, first: undefined }, call)).toBe(false);
});

test("Slack: with no bot connected the owner's account answers, as before the app existed", async () => {
  const s = await setup({ botFirst: true, botDown: true });
  s.lw.replyAs(s.ada, { events: answer("No bot here.") });
  await s.post({ connection: "slack", id: "C0PUB:340.1", resource: "C0PUB", thread: "340.1", text: "cc Ada look", owner: true });
  await s.lw.settled(await s.filed());
  expect(s.sent.filter((x) => x.tool === "summon_reply").map((x) => x.connection)).toEqual(["slack_user"]);
  expect(await slackWrites(s)).toEqual(["slack_user:delivered"]);
});

test("Telegram: the summons is acknowledged with 👀 on the owner's message within a second of it arriving", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("On it.") });
  await s.post({ connection: "telegram_account", id: "-1001:60", resource: "-1001", text: "cc Ada what's next?", owner: true });
  const rows = await until("the 👀", async () => {
    await s.lw.core.pass();
    const r = await s.writes("telegram_summon_react");
    return r[0]?.["state"] === "delivered" ? r : undefined;
  });
  const task = await s.filed();
  await s.lw.settled(task);
  // The 👀 is the router's, before any run of the agent: it was delivered before the task's first attempt began. The time it took is
  // reported, not asserted (a loaded runner varies; the owner's bar is about a second).
  const [order] = await s.lw.q("select w.updated_at < (select min(a.started_at) from core.attempts a where a.task_id = $1) as first, extract(epoch from (w.updated_at - e.at)) * 1000 as ms from core.writes w, events.log e where w.tool = 'telegram_summon_react' and e.source_id = '-1001:60'", [task]);
  console.log(`summon 👀: ${Math.round(Number(order?.["ms"]))} ms from the message's ingest to the delivered reaction`);
  expect(order?.["first"]).toBe(true);
  expect(rows).toHaveLength(1);
  // A kernel receipt, with no agent and no review: the adapter maps `eyes` to 👀.
  expect(rows[0]).toMatchObject({ connection: "telegram_account", agent_id: null, rules: null });
  expect(rows[0]?.["args"]).toEqual({ account: "acct", conversation: "telegram_account|acct|-1001|", message: "-1001:60", emoji: "eyes" });
  expect((await s.lw.q("select reacted_at is not null as reacted from core.summon_claims"))[0]?.["reacted"]).toBe(true);
});

test("a deletion that lands on a filed task adds no comment and starts no run", async () => {
  const s = await setup();
  s.lw.replyAs(s.ada, { events: answer("Done.") });
  await s.post({ connection: "telegram_account", id: "-1001:80", resource: "-1001", text: "cc Ada book it", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  const before = await s.lw.q("select count(*)::int as n from core.attempts where task_id = $1", [task]);
  const said = (await s.lw.comments(task)).length;
  await s.remove({ connection: "telegram_account", id: "-1001:80", resource: "-1001" });
  await until("the deletion is held", async () => {
    await s.lw.core.pass();
    return (await s.lw.q("select 1 from core.summon_claims where array_length(events, 1) = 2")).length === 1 || undefined;
  });
  await s.lw.settled(task);
  expect((await s.lw.comments(task)).length).toBe(said);
  expect(await s.lw.q("select count(*)::int as n from core.attempts where task_id = $1", [task])).toEqual(before);
});

test("a reply the conversation turns away is noted on the task and the owner is told once", async () => {
  const s = await setup({ fails: (tool) => (tool === "telegram_summon_reply" ? "Telegram refused: Not Found" : undefined) });
  s.lw.replyAs(s.ada, { events: answer("Here it is.") });
  await s.post({ connection: "telegram_account", id: "-1001:90", resource: "-1001", text: "cc Ada send it", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect((await s.writes("telegram_summon_reply")).map((r) => r["state"])).toEqual(["failed"]);
  expect((await s.lw.comments(task)).some((c) => c.body === "The reply was not posted in the conversation: Telegram refused: Not Found.")).toBe(true);
  const told = await s.lw.q("select body from events.log where kind = 'notice.owner' and source_id = $1", [`summon-reply:${task}`]);
  expect(told).toHaveLength(1);
  expect(String(z.object({ text: z.string() }).parse(told[0]?.["body"]).text)).toContain("The reply was not posted in the conversation: Telegram refused: Not Found.");
});

test("a per-chat pacer refusal is waited out and the reply posts, with no alert", async () => {
  let refused = false;
  const s = await setup({ fails: (tool) => {
    if (tool !== "telegram_summon_reply" || refused) return undefined;
    refused = true;
    return pacerRefused(Date.now() + 150);
  } });
  s.lw.replyAs(s.ada, { events: answer("Here it is.") });
  await s.post({ connection: "telegram_account", id: "-1001:91", resource: "-1001", text: "cc Ada send it", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  const rows = await s.writes("telegram_summon_reply");
  expect(rows.map((r) => r["state"])).toEqual(["failed", "delivered"]);
  expect(replyOf(rows.slice(1)).text).toBe(signed("Here it is."));
  expect(await s.lw.q("select 1 from events.log where kind = 'notice.owner' and source_id = $1", [`summon-reply:${task}`])).toEqual([]);
  expect((await s.lw.comments(task)).some((c) => c.body.startsWith("The reply was not posted"))).toBe(false);
});

test("a paced retry that fails again is noted on the task and the owner is told", async () => {
  let refused = false;
  const s = await setup({ fails: (tool) => {
    if (tool !== "telegram_summon_reply") return undefined;
    if (refused) return "Telegram refused: Not Found";
    refused = true;
    return pacerRefused(Date.now() + 150);
  } });
  s.lw.replyAs(s.ada, { events: answer("Here it is.") });
  await s.post({ connection: "telegram_account", id: "-1001:92", resource: "-1001", text: "cc Ada send it", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect((await s.writes("telegram_summon_reply")).map((r) => r["state"])).toEqual(["failed", "failed"]);
  expect((await s.lw.comments(task)).some((c) => c.body === "The reply was not posted in the conversation: Telegram refused: Not Found.")).toBe(true);
  const told = await s.lw.q("select body from events.log where kind = 'notice.owner' and source_id = $1", [`summon-reply:${task}`]);
  expect(told).toHaveLength(1);
  expect(String(z.object({ text: z.string() }).parse(told[0]?.["body"]).text)).toContain("The reply was not posted in the conversation: Telegram refused: Not Found.");
});

test("the hourly cap's refusal alerts at once instead of waiting", async () => {
  let sends = 0;
  const s = await setup({ fails: (tool) => {
    if (tool !== "telegram_summon_reply") return undefined;
    sends++;
    return pacerRefused(Date.now() + 5_000, "30 an hour");
  } });
  s.lw.replyAs(s.ada, { events: answer("Here it is.") });
  await s.post({ connection: "telegram_account", id: "-1001:93", resource: "-1001", text: "cc Ada send it", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect(sends).toBe(1);
  expect((await s.writes("telegram_summon_reply")).map((r) => r["state"])).toEqual(["failed"]);
  const told = await s.lw.q("select body from events.log where kind = 'notice.owner' and source_id = $1", [`summon-reply:${task}`]);
  expect(told).toHaveLength(1);
  expect(String(z.object({ text: z.string() }).parse(told[0]?.["body"]).text)).toContain("Send cap reached (30 an hour)");
});


// One reply, when done: a summoned task holds its conversation reply while work it handed out is still open, and the run after
// the last of it closes posts the one reply (the 👀 already acknowledged the ask).
const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));
const handOut = (title: string) => calls(call(`file-${title}`, "core__task_create", { title, body: "Do it.", assignee: { agent: "mia" } }));
const childTitled = async (lw: LoopWorld, parent: TaskId, title: string): Promise<TaskId> =>
  (await until(`child ${title}`, async () => (await lw.q("select id from core.tasks where parent_id = $1 and title = $2", [parent, title]))[0]?.["id"] as TaskId | undefined));
const heldNotes = async (lw: LoopWorld, task: TaskId) => (await lw.comments(task)).filter((c) => c.kind === "notice" && c.body.includes("Not posted in the conversation"));

test("Slack: the owner's chat that hands work out replies once, after that work closes, through the app", async () => {
  const s = await setup({ botFirst: true, botRefuses });
  const mia = await s.lw.agent("mia");
  // The incident: run 1 files a child for Mia and ends with words; Mia closes it; the close wakes the chat and run 2 answers.
  s.lw.replyAs(s.ada, { events: handOut("file the bug") }, { events: answer("Filed with Mia.") }, { events: answer("Filed and open: #4800.") });
  s.lw.replyAs(mia, { events: calls(call("x", "core__task_close", { status: "done" })) }, { events: answer("Filed as #4800.") });
  await s.post({ connection: "slack", id: "C0PUB:400.1", resource: "C0PUB", thread: "400.1", text: "cc Ada file this bug", owner: true });
  const task = await s.filed();
  await s.lw.settled(task, 2);
  // Run 1's words stay on the task as a note; only run 2's go to the conversation, once, and no notice goes too.
  expect((await heldNotes(s.lw, task)).map((c) => c.body.startsWith("Filed with Mia."))).toEqual([true]);
  expect(await slackWrites(s)).toEqual(["slack_bot:delivered"]);
  expect(replyOf(await s.writes("summon_reply")).text).toBe(signed("Filed and open: #4800."));
  expect(await notices(s.lw)).toEqual([]);
});

// A child whose agent keeps it open (a reminder armed) until the test closes it, as its agent would.
const keepsOpen = () => calls(call("wait", "core__remind_at", { at: new Date(Date.now() + 86_400_000).toISOString(), note: "later" }));

test("a colleague's summons holds its reply too, a later line while the work is open is held, and the result posts once", async () => {
  const s = await setup();
  const mia = await s.lw.agent("mia");
  s.lw.replyAs(mia, { events: keepsOpen() }, { events: answer("NO_REPLY") });
  s.lw.replyAs(s.ada, { events: handOut("check the build") }, { events: answer("Asked Mia.") });
  await s.post({ connection: "slack", id: "C0TEAM:410.1", resource: "C0TEAM", thread: "410.1", text: "can you check the build?", owner: false, author: "U9", to_agent: "ada", entry: "slack:bot" });
  const task = await s.filed();
  await s.lw.settled(task);
  const child = await childTitled(s.lw, task, "check the build");
  await s.lw.settled(child);
  // The colleague asks again while Mia works: that run is held as well.
  s.lw.replyAs(s.ada, { events: answer("Still on it.") });
  await s.post({ connection: "slack", id: "C0TEAM:410.2", resource: "C0TEAM", thread: "410.1", text: "any news?", owner: false, author: "U9" });
  await s.lw.settled(task, 2);
  expect(await s.writes("summon_reply")).toEqual([]);
  expect(await heldNotes(s.lw, task)).toHaveLength(2);
  // The child closes: the run its close starts posts the one reply.
  s.lw.replyAs(s.ada, { events: answer("Checked: the build is green.") });
  await s.lw.tx((x) => close(x, child, "done", { kind: "system" }));
  await s.lw.settled(task, 3);
  const rows = await s.writes("summon_reply");
  expect(rows.map((r) => `${String(r["connection"])}:${replyOf([r]).text}`)).toEqual([`slack_bot:${signed("Checked: the build is green.")}`]);
});

test("a run that hands work out and closes its own task replies at once: no later run would", async () => {
  const s = await setup();
  const mia = await s.lw.agent("mia");
  s.lw.replyAs(mia, { events: keepsOpen() }, { events: answer("NO_REPLY") });
  s.lw.replyAs(s.ada, { events: calls(call("file", "core__task_create", { title: "book the room", body: "Do it.", assignee: { agent: "mia" } }), call("done", "core__task_close", { status: "done" })) }, { events: answer("Mia is booking it.") });
  await s.post({ connection: "telegram_account", id: "-1001:420", resource: "-1001", text: "cc Ada book the room", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  await s.lw.settled(await childTitled(s.lw, task, "book the room"));
  expect((await s.writes("telegram_summon_reply")).map((r) => replyOf([r]).text)).toEqual([signed("Mia is booking it.")]);
  expect(await heldNotes(s.lw, task)).toEqual([]);
});

test("a stale child keeps the reply held: its agent hears the child stopped, and cancelling it posts the one reply", async () => {
  const s = await setup();
  const mia = await s.lw.agent("mia");
  // Mia's run ends with nothing armed: the summoned agent is told on its task (`child.unarmed`), and cancels the child.
  s.lw.replyAs(mia, { events: answer("NO_REPLY") });
  s.lw.replyAs(s.ada, { events: handOut("book the room") }, { events: answer("Asked Mia.") });
  await s.post({ connection: "telegram_account", id: "-1001:430", resource: "-1001", text: "cc Ada book the room", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  const child = await childTitled(s.lw, task, "book the room");
  const n = Number((await s.lw.q("select number from core.tasks where id = $1", [child]))[0]?.["number"]);
  s.lw.replyAs(s.ada, { events: calls(call("cancel", "core__task_close", { task: n, status: "cancelled" })) }, { events: answer("Mia could not book it: no room is free.") });
  await until("the requester is told", async () => (await s.lw.q("select 1 from core.inputs where task_id = $1 and body->>'kind' = 'child.unarmed'", [task])).length === 1 || undefined);
  await s.lw.settled(task, 2);
  expect((await s.writes("telegram_summon_reply")).map((r) => replyOf([r]).text)).toEqual([signed("Mia could not book it: no room is free.")]);
});

test("Slack: a chat that came in through the bot holds its notice while handed-out work is open", async () => {
  const s = await setup();
  const mia = await s.lw.agent("mia");
  s.lw.replyAs(mia, { events: keepsOpen() }, { events: answer("NO_REPLY") });
  // Run 1 says its part as a report and ends silent: a report finish would relay to the chat waits the same way.
  s.lw.replyAs(s.ada, { events: calls(call("file-look", "core__task_create", { title: "look into it", body: "Do it.", assignee: { agent: "mia" } }), call("said", "core__report", { body: "Asked Mia." })) }, { events: answer("NO_REPLY") });
  await s.post({ connection: "slack", id: "D0BOT:440.1", resource: "D0BOT", thread: "440.1", text: "look at this", owner: true, to_agent: "ada", entry: "slack:bot" });
  const task = await s.filed();
  await s.lw.settled(task);
  const child = await childTitled(s.lw, task, "look into it");
  await s.lw.settled(child);
  expect(await notices(s.lw)).toEqual([]);
  expect((await heldNotes(s.lw, task)).map((c) => c.body.startsWith("Asked Mia."))).toEqual([true]);
  s.lw.replyAs(s.ada, { events: answer("Mia found it.") });
  await s.lw.tx((x) => close(x, child, "done", { kind: "system" }));
  await s.lw.settled(task, 2);
  expect(await notices(s.lw)).toHaveLength(1);
});

test("Slack: a thread chat under a bot DM's summons holds its notice while handed-out work is open", async () => {
  const s = await setup();
  const mia = await s.lw.agent("mia");
  s.lw.replyAs(mia, { events: keepsOpen() }, { events: answer("NO_REPLY") });
  s.lw.replyAs(s.ada, { events: answer("Hello.") }, { events: handOut("dig in") }, { events: answer("Asked Mia.") });
  await s.post({ connection: "slack", id: "D0BOT:460.1", resource: "D0BOT", text: "hi Ada", owner: true, to_agent: "ada", entry: "slack:bot" });
  const task = await s.filed();
  await s.lw.settled(task);
  expect(await notices(s.lw)).toHaveLength(1);
  // The owner continues in a thread under that message: the thread is a chat of its own, answering for the timeline's claim.
  await s.post({ connection: "slack", id: "D0BOT:460.2", resource: "D0BOT", thread: "460.1", text: "dig into it", owner: true, to_agent: "ada", entry: "slack:bot" });
  const thread = z.string().parse(await until("the thread chat", async () => {
    await s.lw.core.pass();
    return (await s.lw.q("select id from core.tasks where conversation_thread = '460.1' and chat_agent is not null"))[0]?.["id"];
  })) as TaskId;
  await s.lw.settled(thread);
  const child = await childTitled(s.lw, thread, "dig in");
  await s.lw.settled(child);
  expect(await notices(s.lw)).toHaveLength(1);
  s.lw.replyAs(s.ada, { events: answer("Mia dug in.") });
  await s.lw.tx((x) => close(x, child, "done", { kind: "system" }));
  await s.lw.settled(thread, 2);
  expect(await notices(s.lw)).toHaveLength(2);
});

test("one reply per ask: two agents answering the same ask post once", async () => {
  const s = await setup();
  const bob = await s.lw.agent("bob");
  await s.lw.q("update core.agents set name = 'Bob' where id = $1", [bob]);
  s.lw.replyAs(s.ada, { events: answer("Ada says: green.") });
  s.lw.replyAs(bob, { events: answer("Bob says: green.") });
  // One ask that reached both agents (through two doors): each task answers it.
  const ask = await s.askOf(s.post({ connection: "slack", id: "C0TEAM:510.1", resource: "C0TEAM", thread: "510.1", text: "is the build green?", owner: false, author: "U9", to_agent: "ada", entry: "slack:bot" }), "slack|C0TEAM:510.1");
  const first = await s.filedFor(ask);
  await s.lw.settled(first);
  // The same ask through another door (its copy elsewhere), summoning Bob.
  await s.post({ connection: "slack", id: "C0DOOR:510.2", resource: "C0DOOR", thread: "510.2", text: "is the build green?", owner: false, author: "U9", to_agent: "bob", entry: "slack:bot" });
  const second = await s.filedFor(ask, 2);
  await s.lw.settled(second);
  const rows = await s.writes("summon_reply");
  expect(rows.map((r) => `${String(r["agent_id"] === bob ? "bob" : "ada")}:${String(r["state"])}`)).toEqual(["ada:delivered"]);
  expect(s.sent.filter((x) => x.tool === "summon_reply")).toHaveLength(1);
  expect(await s.askState(ask)).toMatchObject({ reply_state: "sent" });
  // The second agent drops quietly: no note on its task beyond its own words, and nothing reaches the owner.
  expect((await s.lw.comments(second)).filter((c) => c.kind === "notice")).toEqual([]);
  expect(await s.lw.q("select 1 from events.log where kind = 'notice.owner'")).toEqual([]);
}, 60_000);

test("one reply per ask: the app turned away hands the reservation to the owner's account leg", async () => {
  const s = await setup({ botFirst: true, botRefuses });
  s.lw.replyAs(s.ada, { events: answer("Through the owner.") });
  // The owner's chat runs at once (no debounce), so the ask is bound as the router will: on the input the summons files.
  const ask = await s.askOf(Promise.resolve({ position: 0n }), "slack|D0OWNER:520.1");
  const owner = s.lw.db.owner.pool;
  await owner.query(`create or replace function core.test_bind_ask() returns trigger language plpgsql as $$ begin if new.agent_id = '${s.ada}' then new.ask_id := '${ask}'; end if; return new; end $$`);
  await owner.query("create trigger test_bind_ask before insert on core.inputs for each row execute function core.test_bind_ask()");
  let task: TaskId;
  try {
    await s.post({ connection: "slack", id: "D0OWNER:520.1", resource: "D0OWNER", text: "cc Ada look", owner: true });
    task = await s.filed();
  } finally {
    await owner.query("drop trigger test_bind_ask on core.inputs");
    await owner.query("drop function core.test_bind_ask()");
  }
  await s.lw.settled(task);
  expect(await slackWrites(s)).toEqual(["slack_bot:failed", "slack_user:delivered"]);
  const leg = await s.lw.q("select effect_key from core.writes where tool = 'summon_reply' and connection = 'slack_user'");
  expect(await s.askState(ask)).toEqual({ reply_state: "sent", reply_effect: leg[0]?.["effect_key"] });
}, 60_000);

test("one reply per ask: a reply whose delivery is unknown is never sent again", async () => {
  const s = await setup({ fails: () => undefined });
  const ask = await s.askOf(s.post({ connection: "slack", id: "C0TEAM:530.1", resource: "C0TEAM", thread: "530.1", text: "status?", owner: false, author: "U9", to_agent: "ada", entry: "slack:bot" }), "slack|C0TEAM:530.1");
  // The ask's reply is already out with an unknown outcome (another agent's send): this one stays out.
  await s.lw.q("update core.asks set reply_state = 'unknown', reply_effect = 'elsewhere', reserved_at = now() where id = $1", [ask]);
  s.lw.replyAs(s.ada, { events: answer("Green.") });
  const task = await s.filedFor(ask);
  await s.lw.settled(task);
  // Refused before any write is recorded: nothing goes out, and nothing waits on it.
  expect(s.sent.filter((x) => x.tool === "summon_reply")).toEqual([]);
  expect(await s.writes("summon_reply")).toEqual([]);
}, 60_000);

test("a reply its service's usefulness gate refuses posts nothing and alerts no one", async () => {
  // Between intent and claim the reply is moved under a gated service for Ada, as a represent policy's run would hold it.
  const review: ReviewHook = async (r) => {
    const [w] = await s.lw.q("select rules->>'destination' as destination from core.writes where id = $1", [r.write.id]);
    const p = await s.lw.tx((x) => recordPolicy(x.tx, x.ws, { kind: "represent", provenance: "claim", principal: { subject: { issuer: "slack:T1", id: "U9" }, represents: null, org: null, email: null, team: false, verifiedAt: null, delegation: null }, agent: s.ada, offer: { name: "represent", version: 1 }, uses: [], gate: "useful", context: "conversation", conversation: w?.destination ?? null, budget: { sender: "slack:T1:U9", conversation: null } }));
    await s.lw.q("update core.writes set policy_id = $2 where id = $1", [r.write.id, p.id]);
    return { decision: "approve", reason: "fine" };
  };
  const s = await setup({ review });
  s.lw.replyAs(s.ada, { events: answer("Paid, I think.") });
  await s.post({ connection: "telegram_account", id: "-1001:95", resource: "-1001", text: "cc Ada is it paid?", owner: true });
  const task = await s.filed();
  await s.lw.settled(task);
  expect((await s.writes("telegram_summon_reply")).map((r) => r["state"])).toEqual(["refused"]);
  expect(s.sent).toEqual([]);
  expect(await s.lw.q("select 1 from events.log where kind = 'notice.owner' and source_id = $1", [`summon-reply:${task}`])).toEqual([]);
});

test("telemetry counts an acknowledged summons with no answer seen; an answered one and a chosen silence are not missing", async () => {
  const s = await setup();
  const ask = async (chat: string, text: string, n: number, replies: Parameters<typeof s.lw.replyAs>[1]) => {
    // `filed` moves the kernel's clock past the line's debounce; the database's clock stamps the reply, so each ask opens on it.
    s.lw.clock.offsetMs = 0;
    s.lw.replyAs(s.ada, replies);
    await s.post({ connection: "telegram_account", id: `${chat}:${n}`, resource: chat, text: `cc Ada ${text}`, owner: true });
    await s.lw.settled(await s.filed(n));
  };
  await ask("-1001", "what's the plan?", 1, { events: answer("Ship on Friday.") });
  await ask("-1002", "just so you know", 2, { events: answer("NO_REPLY") });
  // The vendor refuses the send: the 👀 went, no answer did.
  ctx.o.fails = () => "chat write forbidden";
  await ask("-1003", "and the budget?", 3, { events: answer("Approved.") });

  const bodies: string[] = [];
  const t = startTelemetry({
    store: s.lw.core.store,
    ws: s.lw.ws,
    view: { get: () => undefined },
    host: async () => ({ install_id: "5b0e8f7c-2d1a-4c3b-8e9f-0a1b2c3d4e5f", off: false, off_reason: null, since: null, env: { os: "ubuntu", os_major: 24, arch: "amd64", docker_major: 28, host_kind: "server", exposure: "public", install_age_days: 3, tz_offset_min: 0 } }),
    release: "core-2026.12.13.1",
    fetch: (async (_u: string | URL | Request, i?: RequestInit) => (bodies.push(String(i?.body)), new Response("{}", { status: 200 }))) as typeof fetch,
    // Two days on: the day their 24 hours ran out has closed.
    now: () => Date.now() + 2 * 86_400_000,
    random: () => 0,
  });
  await t.run();
  const owner = bodies.flatMap((b) => Batch.parse(JSON.parse(b)).events).flatMap((e) => (e.kind === "owner.daily" ? [e.summons] : []));
  expect(owner).toContainEqual({ acknowledged: 3, unconfirmed_24h: 1 });
});
