import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, SEND_HEADER, SEND_PROVENANCE, type HostApi } from "@aidenhq/core-sdk";
import { checkPlan } from "../../../src/modhost/index.ts";
import { type Api, GoogleApiError, type Google, GOOGLE } from "../src/client.ts";
import { gmailWrites, summonReads } from "../src/gmail-writes.ts";
import { agentSend } from "../src/mail-map.ts";

// A summoned agent's answer by email: a reply-all to the message that summoned it, in its thread, with the recipients frozen from that
// message by the args hook (never the caller's), from the agent's own address for mail that reached one and from the account otherwise.

const api: Api = { ...GOOGLE };
const gmail = `${api.gmail}/gmail/v1/users/me`;
const tool = gmailWrites.gmail_summon_reply!;

type Msg = { id: string; threadId: string; labelIds?: string[]; headers: Record<string, string> };
const MESSAGES: Msg[] = [
  { id: "m1", threadId: "t1", headers: { From: "Dana <dana@ext.com>", To: "Ada <ada@aidenhq.example>, work@corp.com", Cc: "Lee <lee@ext.com>, DANA@ext.com", Subject: "Budget", "Message-ID": "<m1@ext>", References: "<m0@ext>" } },
  { id: "m2", threadId: "t2", labelIds: ["SENT"], headers: { From: "work@corp.com", To: "Dana <dana@ext.com>", Cc: "ada@aidenhq.example", Subject: "Re: Budget", "Message-ID": "<m2@corp>" } },
  { id: "m3", threadId: "t3", labelIds: ["SENT"], headers: { From: "work@corp.com", To: "work@corp.com", Subject: "note to self cc Ada", "Message-ID": "<m3@corp>" } },
  { id: "m5", threadId: "t5", headers: { From: "Dana <dana@ext.com>", To: "Ada <ada@aidenhq.example>, work@corp.com", Cc: "Lee <lee@ext.com>", Subject: "Plan", "Message-ID": "<m5@ext>" } },
  { id: "m6", threadId: "t5", headers: { From: "Dana <dana@ext.com>", To: "ada@aidenhq.example", Subject: "Re: Plan", "Message-ID": "<m6@ext>" } },
  { id: "m7", threadId: "t7", headers: { From: "Dana <dana@ext.com>", To: "ada@aidenhq.example", Cc: "Lee <lee@ext.com>", Subject: "Offsite", "Message-ID": "<m7@ext>" } },
  { id: "m8", threadId: "t7", headers: { From: "Lee <lee@ext.com>", To: "ada@aidenhq.example, dana@ext.com", Cc: "Zed <zed@ext.com>", Subject: "Re: Offsite", "Message-ID": "<m8@ext>" } },
  { id: "m4", threadId: "t4", headers: { From: "Zed <zed@ext.com>", To: "ada@aidenhq.example", Subject: "Re: Hello", "Message-ID": "<m4@ext>" } },
];

function setup(o: { addresses?: unknown; sendAs?: { sendAsEmail: string; isPrimary?: boolean; verificationStatus?: string }[]; conversations?: string[]; agent?: string; owner?: string } = {}) {
  const g: Google = {
    api,
    get: async (schema, url) => {
      const u = String(url);
      if (u.endsWith("/settings/sendAs")) return schema.parse({ sendAs: o.sendAs ?? [{ sendAsEmail: "work@corp.com", isPrimary: true }, { sendAsEmail: "ada@aidenhq.example", verificationStatus: "accepted" }] });
      const shape = (m: Msg) => ({ id: m.id, threadId: m.threadId, labelIds: m.labelIds, payload: { headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })) } });
      const thread = /threads\/([^/?]+)/.exec(u)?.[1];
      if (thread) {
        const held = MESSAGES.filter((x) => x.threadId === thread);
        if (!held.length) throw new GoogleApiError("gone", 404);
        return schema.parse({ messages: held.map(shape) });
      }
      const one = MESSAGES.find((x) => x.id === /messages\/([^/?]+)/.exec(u)?.[1]);
      if (!one) throw new GoogleApiError("gone", 404);
      return schema.parse(shape(one));
    },
    getText: async () => ({ text: "", truncated: false }),
    readPost: async () => ({}) as never,
  };
  const host: HostApi["host"] = async (fn: string) => {
    if (fn === "agent.key") return { key: o.agent ?? "ada", name: "Ada" };
    if (fn === "task.conversation") return { channel: null, thread: null, conversations: o.conversations ?? [] };
    if (fn === "settings.read") return { google_agent_addresses: { value: o.addresses ?? [{ agent: "ada", address: "ada@aidenhq.example" }] } };
    throw new Error(`no host fn ${fn}`);
  };
  return { g, ctx: { g, ctx: { host } as never, zone: async () => "UTC", owner: async () => o.owner ?? "work@corp.com" } };
}

const AT_ADDRESS = (msg: string, thread = "t1") => ({ conversation: `google_workspace|work|work@corp.com:ada@aidenhq.example|${thread}|gmail:work@corp.com:ada@aidenhq.example`, message: `work@corp.com:${msg}:ada@aidenhq.example`, text: "Done.\n\nSent by Ada" });
const OWN_MAILBOX = (msg: string, thread: string) => ({ conversation: `google_workspace|work|work@corp.com|${thread}`, message: `work@corp.com:${msg}`, text: "Done.\n\nSent by Ada" });
const rawOf = (p: unknown) => Buffer.from((p as { requests: { body: { raw: string } }[] }).requests[0]!.body.raw, "base64url").toString("utf8");

test("a conversation at the agent's address: the hook freezes a reply-all from the anchor, ignoring what the caller passed", async () => {
  const a = AT_ADDRESS("m1");
  const { ctx } = setup({ conversations: [a.conversation] });
  const filled = await tool.args!({ ...a, to: ["evil@x.com"], cc: ["evil2@x.com"] }, ctx);
  // The sender first, the rest of To and Cc after, nobody twice, never the agent's address or the account's own.
  expect(filled).toEqual({ ...a, to: ["dana@ext.com"], cc: ["lee@ext.com"], from: "ada@aidenhq.example", reply_to: "m1" });
  const plan = await tool.plan(filled, ctx);
  const text = rawOf(plan);
  expect(text).toContain('From: "Ada" <ada@aidenhq.example>\r\n');
  expect(text).toContain("To: dana@ext.com\r\n");
  expect(text).toContain("Cc: lee@ext.com\r\n");
  expect(text).toContain("Subject: Re: Budget\r\n");
  expect(text).toContain("In-Reply-To: <m1@ext>\r\n");
  expect(text).toContain("References: <m0@ext>\r\n <m1@ext>\r\n");
  expect(Buffer.from(text.split("\r\n\r\n")[1]!, "base64").toString("utf8")).toBe(a.text);
  expect((plan as { requests: { body: { threadId: string } }[] }).requests[0]!.body.threadId).toBe("t1");
  // The manifest's own verify accepts what the hook filled and the plan sent, and refuses a recipient the hook did not.
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const sends = parsed.manifest.connections?.google_workspace?.sends?.gmail_summon_reply;
  const c = { transport: { kind: "http" as const, base: api.gmail, auth: { kind: "none" as const } }, tools: { read: [], write: [], destructive: ["gmail_summon_reply"] }, sends: {} } as never;
  const spec = { signs: sends!.signs!, verify: sends!.verify! };
  expect(await checkPlan(c, { tool: spec, plan: plan as never, args: filled, allowHttp: true })).toBeUndefined();
  expect(await checkPlan(c, { tool: spec, plan: plan as never, args: { ...filled, to: ["other@ext.com"] }, allowHttp: true })).toContain("To");
});

test("a later message that narrowed the recipients narrows the reply: it answers the thread's newest message", async () => {
  // The summons (m5) went to Dana and Lee; Dana's later message (m6) dropped Lee.
  const a = { ...AT_ADDRESS("m5", "t5"), message: "work@corp.com:m5:ada@aidenhq.example" };
  const { ctx } = setup({ conversations: [a.conversation] });
  expect(await tool.args!(a, ctx)).toEqual({ ...a, to: ["dana@ext.com"], from: "ada@aidenhq.example", reply_to: "m6" });
  expect(rawOf(await tool.plan(await tool.args!(a, ctx), ctx))).toContain("In-Reply-To: <m6@ext>\r\n");
});

test("a later message never widens the reply past the summoning message's audience", async () => {
  // Lee's later message brought Zed in; the summons went to Dana and Lee only.
  const a = { ...AT_ADDRESS("m7", "t7"), message: "work@corp.com:m7:ada@aidenhq.example" };
  const { ctx } = setup({ conversations: [a.conversation] });
  expect(await tool.args!(a, ctx)).toEqual({ ...a, to: ["lee@ext.com"], cc: ["dana@ext.com"], from: "ada@aidenhq.example", reply_to: "m8" });
  // Planned from the message the hook froze, never one read again.
  await expect(tool.plan({ ...a, to: ["dana@ext.com"] }, ctx)).rejects.toThrow(/filled in by the code host/);
});

test("a reply carries the agent-send mark, so even one too long to keep its signature is never the owner's words", async () => {
  const a = { ...AT_ADDRESS("m1"), text: `${"word ".repeat(1200)}\n\nSent by Ada` };
  const { ctx } = setup({ conversations: [a.conversation] });
  const text = rawOf(await tool.plan(await tool.args!(a, ctx), ctx));
  const header = new RegExp(`${SEND_HEADER}: ([^\\r\\n]+)\\r\\n`).exec(text)?.[1];
  expect(header).toBe(SEND_PROVENANCE);
  // As the mailbox's own sent copy, the mail feed's own test reads it as an agent's send.
  expect(agentSend({ id: "s1", threadId: "t1", labelIds: ["SENT"], payload: { headers: [{ name: SEND_HEADER, value: header! }] } })).toBe(true);
  // The same reply planned again is the same mail (a retried intent hashes the same).
  expect(rawOf(await tool.plan(await tool.args!(a, ctx), ctx))).toBe(text);
});

test("the owner's own mailbox is answered from the account: to the people the owner wrote to, the owner when it was to themselves", async () => {
  const sent = OWN_MAILBOX("m2", "t2");
  const { ctx } = setup({ conversations: [sent.conversation, OWN_MAILBOX("m3", "t3").conversation] });
  expect(await tool.args!(sent, ctx)).toEqual({ ...sent, to: ["dana@ext.com"], cc: ["ada@aidenhq.example"], reply_to: "m2" });
  const self = OWN_MAILBOX("m3", "t3");
  expect(await tool.args!(self, ctx)).toEqual({ ...self, to: ["work@corp.com"], reply_to: "m3" });
  // No From header: Gmail sends as the account.
  expect(rawOf(await tool.plan(await tool.args!(self, ctx), ctx))).not.toContain("From:");
});

test("a reply is refused for another conversation, another account, another thread, a gone message or an address that is not the agent's", async () => {
  const a = AT_ADDRESS("m1");
  const own = setup({ conversations: [a.conversation] });
  // Not a conversation this task was summoned from.
  await expect(tool.args!(AT_ADDRESS("m4", "t4"), own.ctx)).rejects.toThrow(/not a conversation this task was summoned from/);
  // The bound sign-in is another account's.
  await expect(tool.args!(a, setup({ conversations: [a.conversation], owner: "other@corp.com" }).ctx)).rejects.toThrow(/another Google account/);
  // The message is not in the conversation's thread.
  const wrongThread = AT_ADDRESS("m4", "t1");
  await expect(tool.args!(wrongThread, setup({ conversations: [wrongThread.conversation] }).ctx)).rejects.toThrow(/not in the conversation's thread/);
  // A message id of another account or address, or none at all.
  await expect(tool.args!({ ...a, message: "x@y.com:m1:ada@aidenhq.example" }, own.ctx)).rejects.toThrow(/not in the conversation/);
  await expect(tool.args!({ ...a, message: "work@corp.com:m1" }, own.ctx)).rejects.toThrow(/not in the conversation/);
  const gone = AT_ADDRESS("m9", "t9");
  await expect(tool.args!(gone, setup({ conversations: [gone.conversation] }).ctx)).rejects.toThrow(/is gone/);
  // The address belongs to another agent, or the mailbox can no longer send as it.
  await expect(tool.args!(a, setup({ conversations: [a.conversation], agent: "bob" }).ctx)).rejects.toThrow(/not this agent's email address/);
  await expect(tool.args!(a, setup({ conversations: [a.conversation], sendAs: [{ sendAsEmail: "work@corp.com", isPrimary: true }] }).ctx)).rejects.toThrow(/cannot send as ada@aidenhq.example/);
});

test("right before the send only the sending identity is read again: the recipients stay as decided", async () => {
  const a = AT_ADDRESS("m1");
  const filled = { ...a, to: ["dana@ext.com"], cc: ["lee@ext.com"], from: "ada@aidenhq.example", reply_to: "m1" };
  expect(await tool.args!(filled, setup({ conversations: [a.conversation] }).ctx, true)).toEqual(filled);
  // The identity gone since, the send stops.
  await expect(tool.args!(filled, setup({ conversations: [a.conversation], sendAs: [{ sendAsEmail: "work@corp.com", isPrimary: true }] }).ctx, true)).rejects.toThrow(/cannot send as/);
});

test("a reply without the code host's recipients is not planned", async () => {
  const a = AT_ADDRESS("m1");
  await expect(tool.plan(a, setup({ conversations: [a.conversation] }).ctx)).rejects.toThrow(/recipients are filled in by the code host/);
});

test("a summoned conversation's audience is the people the reply-all goes to, each a person of mail only, never the thread's whole readership", async () => {
  const a = AT_ADDRESS("m1");
  const { ctx } = setup();
  const out = await summonReads.gmail_summon_audience!.run({ conversation: a.conversation, message: a.message }, ctx);
  const person = (subject: string) => ({ subject, agent: false, member: false, guest: false, org: null, email: null, ns: "work" });
  // Dana (the sender) and Lee (Cc), nobody twice; never the agent's address or the account's own.
  expect(out).toEqual({ members: [person("dana@ext.com"), person("lee@ext.com")], complete: true, whole: false });
  // Another account's conversation is not this mailbox's to describe.
  await expect(summonReads.gmail_summon_audience!.run({ conversation: a.conversation, message: a.message }, setup({ owner: "other@corp.com" }).ctx)).rejects.toThrow(/another Google account/);
});
