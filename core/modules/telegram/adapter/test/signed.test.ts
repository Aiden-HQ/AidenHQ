// The send path end to end, over MCP: every write tool goes through `adapterGuard`, so an unsigned, altered, expired or unsigned-text
// call never reaches Telegram and a replay sends once. Authorizations are made as the kernel makes them (signSendAuth).
import { generateKeyPairSync } from "node:crypto";
import { adapterGuard, argsDigest, effectLedger, SendAnswer, signSendAuth, STATUS_TOOL, type SendAuth } from "@aidenhq/core-sdk/adapter";
import { adapterContract } from "../../../../test/fakes/adapter-contract.ts";
import { expect, test } from "bun:test";
import { z } from "zod";
import type { Auth } from "../src/auth.js";
import { confirmations, sender } from "../src/send.js";
import { buildServer } from "../src/server.js";
import { FakeTd } from "./fake-td.js";
import { connect, ME, tmp } from "./helpers.js";

const SIG = "-- Aiden, an AI agent";
const WS = "00000000-0000-4000-8000-000000000001";

function world(now = Date.now) {
  const keys = generateKeyPairSync("ed25519");
  const done = confirmations(async () => undefined);
  const td: FakeTd = new FakeTd()
    .on("getChat", { id: -1, type: { _: "chatTypeSupergroup", is_channel: false } })
    .on("getMessage", { id: 2, is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id } })
    .on("addMessageReaction", {})
    .on("deleteMessages", {})
    .on("editMessageText", {})
    .on("setChatDraftMessage", {})
    .on("sendMessage", (r: { chat_id: number }) => {
      queueMicrotask(() => done.handle({ _: "updateMessageSendSucceeded", old_message_id: 900, message: { id: 1000, chat_id: r.chat_id } }));
      return { id: 900, chat_id: r.chat_id };
    });
  const guard = adapterGuard({ workspace: WS, connection: "telegram_account", publicKey: keys.publicKey, ledger: effectLedger(tmp("effects.sqlite")), now });
  const auth = { td: () => td, me: () => ME, status: () => ({ state: "ok" as const, configured: true, since: "" }) } as unknown as Auth;
  const send = sender({ td: () => td, me: () => ME, excluded: new Set(), confirmations: done });
  const sign = (tool: string, args: unknown, o: Partial<SendAuth> = {}) =>
    signSendAuth(keys.privateKey, { workspace: WS, writeId: "w1", effectKey: "k1", connection: "telegram_account", tool, digest: argsDigest(args), exp: Date.now() + 60_000, signature: SIG, ...o });
  const calls = (tool: string) => td.calls.filter((c) => c._ === tool).length;
  return { td, sign, calls, client: () => connect(buildServer({ auth, guard, send })) };
}
const call = async (client: Awaited<ReturnType<ReturnType<typeof world>["client"]>>, name: string, args: Record<string, unknown>, token?: string) => {
  const r = (await client.callTool({ name, arguments: args, ...(token ? { _meta: { "aidenhq/auth": token } } : {}) })) as { content: { text: string }[] };
  return SendAnswer.parse(JSON.parse(r.content[0]!.text));
};
const signed = { chat_id: "-1", text: `hello\n\n${SIG}` };
const VENDOR = ["sendMessage", "addMessageReaction", "deleteMessages", "editMessageText", "setChatDraftMessage", "setMessageSenderBlockList", "forwardMessages"];
const vendorCalls = (w: ReturnType<typeof world>) => VENDOR.reduce((n, t) => n + w.calls(t), 0);

test("a signed send is delivered with the final message id", async () => {
  const w = world();
  const r = await call(await w.client(), "telegram_send", signed, w.sign("telegram_send", signed));
  expect(r).toEqual({ outcome: "delivered", result: { message_id: 1000 } });
});

const READS = ["telegram_owner", "telegram_list_chats", "telegram_read_chat", "telegram_search", "telegram_get_message", "telegram_chat_info", "telegram_notices", STATUS_TOOL, "aidenhq_account"];
const WRITES: Record<string, Record<string, unknown>> = {
  telegram_block_user: { chat_id: "-1" },
  telegram_delete_chat: { chat_id: "-1" },
  telegram_delete_incoming: { chat_id: "-1", message_id: "2" },
  telegram_delete_own: { chat_id: "-1", message_id: "2" },
  telegram_edit_own: { chat_id: "-1", message_id: "2", text: "x" },
  telegram_forward: { from_chat_id: "-2", chat_id: "-1", message_id: "2" },
  telegram_react: { chat_id: "-1", message_id: "2", emoji: "👍" },
  telegram_reply: { chat_id: "-1", reply_to_message_id: "2", text: "x" },
  telegram_save_draft: { chat_id: "-1", text: "x" },
  telegram_send: { chat_id: "-1", text: "x" },
  telegram_summon_reply: { conversation: "telegram_account|a|-1|", message: "-1:2", text: "x" },
  telegram_summon_react: { conversation: "telegram_account|a|-1|", message: "-1:2", emoji: "eyes" },
};

adapterContract({
  name: "telegram",
  workspace: WS,
  connection: "telegram_account",
  signature: SIG,
  async make() {
    const w = world();
    const c = await w.client();
    return {
      call: (tool, args, token) => call(c, tool, args, token),
      sign: (tool, args, o) => w.sign(tool, args, o),
      vendorCalls: () => vendorCalls(w),
      tools: async () => (await c.listTools()).tools.map((x) => x.name),
    };
  },
  send: "telegram_send",
  reply: "telegram_reply",
  forward: "telegram_forward",
  text: (text) => ({ chat_id: "-1", text }),
  elsewhere: { chat_id: "-2", text: `hello\n\n${SIG}` },
  forwardArgs: WRITES.telegram_forward!,
  nonWrites: READS,
  writes: WRITES,
  signedTools: [
    ["telegram_reply", { chat_id: "-1", reply_to_message_id: "2", text: `x\n\n${SIG}` }],
    ["telegram_edit_own", { chat_id: "-1", message_id: "2", text: `x\n\n${SIG}` }],
  ],
  bareTools: [
    ["telegram_react", { chat_id: "-1", message_id: "2", emoji: "👍" }],
    ["telegram_delete_own", { chat_id: "-1", message_id: "2" }],
    ["telegram_save_draft", { chat_id: "-1", text: "an unsigned draft" }], // drafts carry no footer
  ],
  async ownerFails(state) {
    const keys = generateKeyPairSync("ed25519");
    const guard = adapterGuard({ workspace: WS, connection: "telegram_account", publicKey: keys.publicKey, ledger: effectLedger(tmp("e.sqlite")) });
    const auth = { td: () => new FakeTd(), me: () => ME, status: () => ({ state, configured: true, since: "" }) } as unknown as Auth;
    const c = await connect(buildServer({ auth, guard, send: sender({ td: () => undefined, me: () => undefined, excluded: new Set(), confirmations: confirmations() }) }));
    return ((await c.callTool({ name: "telegram_owner", arguments: {} })) as { isError?: boolean }).isError === true;
  },
});

test("the kernel's summoned reply answers the message it names, in its chat, signed", async () => {
  const w = world();
  const args = { conversation: "telegram_account|a|-1|", message: "-1:2", text: `the plan\n\n${SIG}` };
  expect((await call(await w.client(), "telegram_summon_reply", args, w.sign("telegram_summon_reply", args))).outcome).toBe("delivered");
  const sent = w.td.calls.find((c) => c._ === "sendMessage") as unknown as { chat_id: number; reply_to?: { message_id?: number } } | undefined;
  expect(sent?.chat_id).toBe(-1);
  expect(sent?.reply_to?.message_id).toBe(2);
  // A reply to a message inside a forum topic goes to that topic.
  w.td.on("getMessage", { id: 2, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 5 }, topic_id: { _: "messageTopicForum", forum_topic_id: 7 } });
  expect((await call(await w.client(), "telegram_summon_reply", args, w.sign("telegram_summon_reply", args, { effectKey: "k3" }))).outcome).toBe("delivered");
  expect(w.td.calls.filter((c) => c._ === "sendMessage").at(-1)).toMatchObject({ topic_id: { _: "messageTopicForum", forum_topic_id: 7 } });
  const bare = { ...args, text: "the plan" };
  expect((await call(await w.client(), "telegram_summon_reply", bare, w.sign("telegram_summon_reply", bare, { effectKey: "k2" }))).outcome).toBe("refused");
});
