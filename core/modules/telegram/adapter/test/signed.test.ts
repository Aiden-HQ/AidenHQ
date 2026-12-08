// The send path end to end, over MCP: every write tool goes through `adapterGuard`, so an unsigned, altered, expired or unsigned-text
// call never reaches Telegram and a replay sends once. Authorizations are made as the kernel makes them (signSendAuth).
import { generateKeyPairSync } from "node:crypto";
import { adapterGuard, argsDigest, effectLedger, SendAnswer, signSendAuth, STATUS_TOOL, type SendAuth } from "@aidenhq/core-sdk/adapter";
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
const VENDOR = ["sendMessage", "addMessageReaction", "deleteMessages", "editMessageText", "setChatDraftMessage", "setMessageSenderBlockList"];
const vendorCalls = (w: ReturnType<typeof world>) => VENDOR.reduce((n, t) => n + w.calls(t), 0);

test("an authorized, signed send is delivered once, with the final message id", async () => {
  const w = world();
  const r = await call(await w.client(), "telegram_send", signed, w.sign("telegram_send", signed));
  expect(r).toEqual({ outcome: "delivered", result: { message_id: 1000 } });
  expect(w.calls("sendMessage")).toBe(1);
});

test("a send with no authorization is refused unsigned, and nothing reaches Telegram", async () => {
  const w = world();
  expect(await call(await w.client(), "telegram_send", signed)).toEqual({ outcome: "refused", why: "unsigned" });
  expect(vendorCalls(w)).toBe(0);
});

test("an altered, expired or other-connection authorization is refused", async () => {
  const w = world();
  const c = await w.client();
  expect(await call(c, "telegram_send", { ...signed, text: `hellp\n\n${SIG}` }, w.sign("telegram_send", signed))).toEqual({ outcome: "refused", why: "altered" });
  expect(await call(c, "telegram_send", signed, w.sign("telegram_reply", signed))).toEqual({ outcome: "refused", why: "altered" });
  expect(await call(c, "telegram_send", signed, w.sign("telegram_send", signed, { connection: "other" }))).toEqual({ outcome: "refused", why: "altered" });
  expect(await call(c, "telegram_send", signed, w.sign("telegram_send", signed, { exp: Date.now() - 1 }))).toEqual({ outcome: "refused", why: "expired" });
  expect(vendorCalls(w)).toBe(0);
});

test("text without the agent signature is refused even with a valid authorization", async () => {
  const w = world();
  const bare = { chat_id: "-1", text: "hello" };
  expect(await call(await w.client(), "telegram_send", bare, w.sign("telegram_send", bare))).toEqual({ outcome: "refused", why: "no_agent_signature" });
  expect(vendorCalls(w)).toBe(0);
});

test("the owner's own action carries their words unsigned", async () => {
  const w = world();
  const bare = { chat_id: "-1", text: "hello" };
  expect((await call(await w.client(), "telegram_send", bare, w.sign("telegram_send", bare, { owner: true }))).outcome).toBe("delivered");
});

test("a replayed authorization sends once and answers the recorded result", async () => {
  const w = world();
  const c = await w.client();
  const token = w.sign("telegram_send", signed);
  const first = await call(c, "telegram_send", signed, token);
  expect(await call(c, "telegram_send", signed, token)).toEqual(first);
  expect(w.calls("sendMessage")).toBe(1);
});

test("the same authorization sent at the same moment sends once", async () => {
  const w = world();
  const c = await w.client();
  const token = w.sign("telegram_send", signed);
  const [a, b] = await Promise.all([call(c, "telegram_send", signed, token), call(c, "telegram_send", signed, token)]);
  expect(w.calls("sendMessage")).toBe(1);
  // One of them sent; the other is told it is in flight or gets the recorded result, never a second send.
  expect([a.outcome, b.outcome]).toContain("delivered");
  expect(["delivered", "in_flight"]).toContain([a.outcome, b.outcome].filter((o) => o !== "delivered")[0] ?? "delivered");
});

test("agent forwards never dispatch, even with a hand-built authorization", async () => {
  const w = world();
  const args = { from_chat_id: "-2", chat_id: "-1", message_id: "2" };
  w.td.on("forwardMessages", { messages: [] });
  expect(await call(await w.client(), "telegram_forward", args, w.sign("telegram_forward", args))).toMatchObject({ outcome: "refused", why: "refused" });
  expect(await call(await w.client(), "telegram_forward", args)).toMatchObject({ outcome: "refused", why: "refused" });
  expect(w.calls("forwardMessages")).toBe(0);
});

test("every write tool the server registers is in the guarded table, and none runs unsigned", async () => {
  const w = world();
  const c = await w.client();
  const { tools } = await c.listTools();
  const reads = ["telegram_owner", "telegram_list_chats", "telegram_read_chat", "telegram_search", "telegram_get_message", "telegram_chat_info", "telegram_notices", STATUS_TOOL, "aidenhq_account"];
  const signin = tools.map((t) => t.name).filter((n) => n.startsWith("aidenhq_pair_") || n === "aidenhq_unpair");
  const writes = tools.map((t) => t.name).filter((n) => ![...reads, ...signin].includes(n));
  expect(writes.sort()).toEqual(["telegram_block_user", "telegram_delete_incoming", "telegram_delete_own", "telegram_edit_own", "telegram_forward", "telegram_react", "telegram_reply", "telegram_save_draft", "telegram_send", "telegram_summon_reply"]);
  const args: Record<string, Record<string, unknown>> = {
    telegram_block_user: { chat_id: "-1" },
    telegram_delete_incoming: { chat_id: "-1", message_id: "2" },
    telegram_delete_own: { chat_id: "-1", message_id: "2" },
    telegram_edit_own: { chat_id: "-1", message_id: "2", text: "x" },
    telegram_forward: { from_chat_id: "-2", chat_id: "-1", message_id: "2" },
    telegram_react: { chat_id: "-1", message_id: "2", emoji: "👍" },
    telegram_reply: { chat_id: "-1", reply_to_message_id: "2", text: "x" },
    telegram_save_draft: { chat_id: "-1", text: "x" },
    telegram_send: { chat_id: "-1", text: "x" },
    telegram_summon_reply: { conversation: "telegram_account|a|-1|", message: "-1:2", text: "x" },
  };
  for (const name of writes) expect(await call(c, name, args[name]!), name).toMatchObject({ outcome: "refused" });
  expect(vendorCalls(w)).toBe(0);
});

test("each signed text tool needs the signature, the others only the authorization", async () => {
  const w = world();
  const c = await w.client();
  const cases: [string, Record<string, unknown>][] = [
    ["telegram_reply", { chat_id: "-1", reply_to_message_id: "2", text: `x\n\n${SIG}` }],
    ["telegram_edit_own", { chat_id: "-1", message_id: "2", text: `x\n\n${SIG}` }],
    ["telegram_react", { chat_id: "-1", message_id: "2", emoji: "👍" }],
    ["telegram_delete_own", { chat_id: "-1", message_id: "2" }],
    ["telegram_save_draft", { chat_id: "-1", text: "an unsigned draft" }], // drafts carry no footer
  ];
  let n = 0;
  for (const [name, args] of cases) expect((await call(c, name, args, w.sign(name, args, { effectKey: `k${n++}` }))).outcome, name).toBe("delivered");
  const bare = { chat_id: "-1", text: "x" };
  for (const name of ["telegram_reply", "telegram_edit_own"]) {
    const args = { ...bare, ...(name === "telegram_reply" ? { reply_to_message_id: "2" } : {}), ...(name === "telegram_edit_own" ? { message_id: "2" } : {}) };
    expect((await call(c, name, args, w.sign(name, args, { effectKey: `k${n++}` }))).outcome, name).toBe("refused");
  }
});

test("the kernel's summoned reply answers the message it names, in its chat, signed", async () => {
  const w = world();
  const args = { conversation: "telegram_account|a|-1|", message: "-1:2", text: `the plan\n\n${SIG}` };
  expect((await call(await w.client(), "telegram_summon_reply", args, w.sign("telegram_summon_reply", args))).outcome).toBe("delivered");
  const sent = w.td.calls.find((c) => c._ === "sendMessage") as unknown as { chat_id: number; reply_to?: { message_id?: number } } | undefined;
  expect(sent?.chat_id).toBe(-1);
  expect(sent?.reply_to?.message_id).toBe(2);
  const bare = { ...args, text: "the plan" };
  expect((await call(await w.client(), "telegram_summon_reply", bare, w.sign("telegram_summon_reply", bare, { effectKey: "k2" }))).outcome).toBe("refused");
});

test("a reply into a forum topic goes to the replied-to message's topic", async () => {
  const w = world();
  w.td.on("getMessage", { id: 2, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 5 }, topic_id: { _: "messageTopicForum", forum_topic_id: 7 } });
  const args = { conversation: "telegram_account|a|-1|", message: "-1:2", text: `the plan\n\n${SIG}` };
  expect((await call(await w.client(), "telegram_summon_reply", args, w.sign("telegram_summon_reply", args))).outcome).toBe("delivered");
  expect(w.td.calls.find((c) => c._ === "sendMessage")).toMatchObject({ topic_id: { _: "messageTopicForum", forum_topic_id: 7 } });
});

test("aidenhq_status answers from the ledger", async () => {
  const w = world();
  const c = await w.client();
  const status = async (effectKey: string) => JSON.parse(((await c.callTool({ name: STATUS_TOOL, arguments: { workspace: WS, effectKey } })) as { content: { text: string }[] }).content[0]!.text);
  await call(c, "telegram_send", signed, w.sign("telegram_send", signed));
  expect(await status("k1")).toMatchObject({ state: "delivered", result: { message_id: 1000 } });
  expect(z.object({ state: z.string() }).parse(await status("never-seen")).state).toBe("failed");
});

test("telegram_owner, the connection's health read, fails while the account is not signed in or was revoked", async () => {
  const keys = generateKeyPairSync("ed25519");
  const guard = adapterGuard({ workspace: WS, connection: "telegram_account", publicKey: keys.publicKey, ledger: effectLedger(tmp("e.sqlite")) });
  const owner = async (state: string) => {
    const auth = { td: () => new FakeTd(), me: () => ME, status: () => ({ state, configured: true, since: "" }) } as unknown as Auth;
    const c = await connect(buildServer({ auth, guard, send: sender({ td: () => undefined, me: () => undefined, excluded: new Set(), confirmations: confirmations() }) }));
    return (await c.callTool({ name: "telegram_owner", arguments: {} })) as { isError?: boolean };
  };
  expect((await owner("ok")).isError).toBeFalsy();
  expect((await owner("missing")).isError).toBe(true);
  expect((await owner("expired")).isError).toBe(true);
});
