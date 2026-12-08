// The send path end to end, over MCP: every write tool goes through `adapterGuard`, so an unsigned, altered, expired or unsigned-text
// call never reaches WhatsApp and a replay sends once. Authorizations are made as the kernel makes them (signSendAuth).
import { generateKeyPairSync } from "node:crypto";
import { adapterGuard, argsDigest, effectLedger, SendAnswer, signSendAuth, STATUS_TOOL, type SendAuth } from "@aidenhq/core-sdk/adapter";
import { expect, test } from "bun:test";
import type { Auth } from "../src/auth.js";
import { sender } from "../src/send.js";
import { buildServer } from "../src/server.js";
import { connect, ME, setup, tmp } from "./helpers.js";

const SIG = "-- Aiden, an AI agent";
const WS = "00000000-0000-4000-8000-000000000001";
const CHAT = "5551@s.whatsapp.net";

function world() {
  const keys = generateKeyPairSync("ed25519");
  const s = setup({ answers: { group_create: () => ({ jid: "999-1@g.us" }), group_info: () => ({ members: [{ jid: ME.jid }] }) } });
  s.handle({ event: "message", data: { chat: CHAT, id: "MINE", sender: ME.jid, from_me: true, ts: 1_799_999_000, text: "mine" } });
  const guard = adapterGuard({ workspace: WS, connection: "whatsapp_account", publicKey: keys.publicKey, ledger: effectLedger(tmp("effects.sqlite")) });
  const auth = { wa: () => s.wa.client, me: () => ME, status: () => ({ state: "ok" as const, configured: true, since: "" }) } as unknown as Auth;
  const send = sender({ wa: () => s.wa.client, store: s.store, aliases: s.names, excluded: s.excluded, me: () => ME });
  const sign = (tool: string, args: unknown, o: Partial<SendAuth> = {}) =>
    signSendAuth(keys.privateKey, { workspace: WS, writeId: "w1", effectKey: "k1", connection: "whatsapp_account", tool, digest: argsDigest(args), exp: Date.now() + 60_000, signature: SIG, ...o });
  const sent = () => s.wa.calls.filter((c) => ["send", "react", "edit", "revoke", "forward"].includes(c.call)).length;
  return { sign, sent, wa: s.wa, client: () => connect(buildServer({ auth, guard, send, store: s.store, aliases: s.names, excluded: s.excluded })) };
}
const call = async (client: Awaited<ReturnType<ReturnType<typeof world>["client"]>>, name: string, args: Record<string, unknown>, token?: string) => {
  const r = (await client.callTool({ name, arguments: args, ...(token ? { _meta: { "aidenhq/auth": token } } : {}) })) as { content: { text: string }[] };
  return SendAnswer.parse(JSON.parse(r.content[0]!.text));
};
const signed = { chat_id: CHAT, text: `hello\n\n${SIG}` };

test("an authorized, signed send is delivered once, with the message id", async () => {
  const w = world();
  const r = await call(await w.client(), "whatsapp_send", signed, w.sign("whatsapp_send", signed));
  expect(r.outcome).toBe("delivered");
  expect(w.sent()).toBe(1);
});

test("a send with no authorization is refused unsigned, and nothing reaches WhatsApp", async () => {
  const w = world();
  expect(await call(await w.client(), "whatsapp_send", signed)).toEqual({ outcome: "refused", why: "unsigned" });
  expect(w.sent()).toBe(0);
});

test("an altered, expired or other-tool authorization is refused", async () => {
  const w = world();
  const c = await w.client();
  expect(await call(c, "whatsapp_send", { ...signed, text: `hellp\n\n${SIG}` }, w.sign("whatsapp_send", signed))).toEqual({ outcome: "refused", why: "altered" });
  expect(await call(c, "whatsapp_send", signed, w.sign("whatsapp_reply", signed))).toEqual({ outcome: "refused", why: "altered" });
  expect(await call(c, "whatsapp_send", signed, w.sign("whatsapp_send", signed, { exp: Date.now() - 1 }))).toEqual({ outcome: "refused", why: "expired" });
  expect(w.sent()).toBe(0);
});

test("text without the agent signature is refused even with a valid authorization; the owner's own action carries their words unsigned", async () => {
  const w = world();
  const bare = { chat_id: CHAT, text: "hello" };
  const c = await w.client();
  expect(await call(c, "whatsapp_send", bare, w.sign("whatsapp_send", bare))).toEqual({ outcome: "refused", why: "no_agent_signature" });
  expect(w.sent()).toBe(0);
  expect((await call(c, "whatsapp_send", bare, w.sign("whatsapp_send", bare, { owner: true, effectKey: "k2" }))).outcome).toBe("delivered");
});

test("a reaction carries one emoji and nothing else, and a chat id has no dotted spelling", async () => {
  const w = world();
  const c = await w.client();
  const reaction = (emoji: string) => ({ chat_id: CHAT, message_id: "MINE", emoji });
  for (const [emoji, outcome] of [["👍", "delivered"], ["👨\u200D👩\u200D👧", "delivered"], ["thanks", "schema"], ["👍 ok", "schema"]] as const) {
    const args = reaction(emoji);
    const r = (await c.callTool({ name: "whatsapp_react", arguments: args, _meta: { "aidenhq/auth": w.sign("whatsapp_react", args, { effectKey: `r-${emoji}` }) } })) as { isError?: boolean; content: { text: string }[] };
    if (outcome === "schema") expect(r.isError, emoji).toBe(true);
    else expect(SendAnswer.parse(JSON.parse(r.content[0]!.text)).outcome, emoji).toBe("delivered");
  }
  const dotted = { chat_id: "5551.0@s.whatsapp.net", text: `x\n\n${SIG}` };
  const bad = (await c.callTool({ name: "whatsapp_send", arguments: dotted, _meta: { "aidenhq/auth": w.sign("whatsapp_send", dotted) } })) as { isError?: boolean };
  expect(bad.isError).toBe(true);
  expect(w.wa.calls.filter((x) => x.call === "react")).toHaveLength(2);
  expect(w.wa.calls.some((x) => x.call === "send" && String(x.args.chat).includes("."))).toBe(false);
});

test("a replayed or concurrent authorization sends once", async () => {
  const w = world();
  const c = await w.client();
  const token = w.sign("whatsapp_send", signed);
  const first = await call(c, "whatsapp_send", signed, token);
  expect(await call(c, "whatsapp_send", signed, token)).toEqual(first);
  const w2 = world();
  const c2 = await w2.client();
  const t2 = w2.sign("whatsapp_send", signed);
  const [a, b] = await Promise.all([call(c2, "whatsapp_send", signed, t2), call(c2, "whatsapp_send", signed, t2)]);
  expect([a.outcome, b.outcome]).toContain("delivered");
  expect(w.sent()).toBe(1);
  expect(w2.sent()).toBe(1);
});

test("agent forwards never dispatch, even with a hand-built authorization", async () => {
  const w = world();
  const args = { from_chat_id: "6@s.whatsapp.net", chat_id: CHAT, message_id: "M1" };
  expect(await call(await w.client(), "whatsapp_forward", args, w.sign("whatsapp_forward", args))).toMatchObject({ outcome: "refused", why: "refused" });
  expect(await call(await w.client(), "whatsapp_forward", args)).toMatchObject({ outcome: "refused", why: "refused" });
  expect(w.wa.calls.some((c) => c.call === "forward")).toBe(false);
});

test("every write tool the server registers is in the guarded table, and none runs unsigned", async () => {
  const w = world();
  const c = await w.client();
  const { tools } = await c.listTools();
  const others = ["whatsapp_owner", "whatsapp_list_chats", "whatsapp_read_chat", "whatsapp_search", "whatsapp_get_message", "whatsapp_chat_info", "whatsapp_notices", STATUS_TOOL, "aidenhq_account"];
  const writes = tools.map((t) => t.name).filter((n) => !others.includes(n) && !n.startsWith("aidenhq_pair_") && n !== "aidenhq_unpair");
  expect(writes.sort()).toEqual(["send_notice", "whatsapp_delete_own", "whatsapp_edit_own", "whatsapp_forward", "whatsapp_react", "whatsapp_reply", "whatsapp_send", "whatsapp_summon_reply"]);
  const args: Record<string, Record<string, unknown>> = {
    send_notice: { text: "x" },
    whatsapp_delete_own: { chat_id: CHAT, message_id: "MINE" },
    whatsapp_edit_own: { chat_id: CHAT, message_id: "MINE", text: "x" },
    whatsapp_forward: { from_chat_id: "6@s.whatsapp.net", chat_id: CHAT, message_id: "M1" },
    whatsapp_react: { chat_id: CHAT, message_id: "MINE", emoji: "👍" },
    whatsapp_reply: { chat_id: CHAT, reply_to_message_id: "MINE", text: "x" },
    whatsapp_send: { chat_id: CHAT, text: "x" },
    whatsapp_summon_reply: { conversation: `whatsapp_account|a|${CHAT}|`, message: `${CHAT}:MINE`, text: "x" },
  };
  for (const name of writes) expect(await call(c, name, args[name]!), name).toMatchObject({ outcome: "refused" });
  expect(w.sent()).toBe(0);
});

test("each signed text tool needs the signature, the others only the authorization", async () => {
  const w = world();
  const c = await w.client();
  const cases: [string, Record<string, unknown>][] = [
    ["whatsapp_reply", { chat_id: CHAT, reply_to_message_id: "MINE", text: `x\n\n${SIG}` }],
    ["whatsapp_edit_own", { chat_id: CHAT, message_id: "MINE", text: `x\n\n${SIG}` }],
    ["whatsapp_react", { chat_id: CHAT, message_id: "MINE", emoji: "👍" }],
    ["whatsapp_delete_own", { chat_id: CHAT, message_id: "MINE" }],
    ["send_notice", { text: "approval needed", kind: "decision", task: "t1", questions: ["Yes", "No"], decision: { write: "w", id: "d" } }], // a notice to the owner carries no signature
  ];
  let n = 0;
  for (const [name, args] of cases) expect((await call(c, name, args, w.sign(name, args, { effectKey: `k${n++}` }))).outcome, name).toBe("delivered");
  for (const name of ["whatsapp_reply", "whatsapp_edit_own"]) {
    const args = { chat_id: CHAT, text: "x", ...(name === "whatsapp_reply" ? { reply_to_message_id: "MINE" } : { message_id: "MINE" }) };
    expect((await call(c, name, args, w.sign(name, args, { effectKey: `k${n++}` }))).outcome, name).toBe("refused");
  }
});

test("the kernel's summoned reply quotes the message it names, in its chat, signed", async () => {
  const w = world();
  const args = { account: "a", conversation: `whatsapp_account|a|${CHAT}|`, message: `${CHAT}:MINE`, text: `booked\n\n${SIG}` };
  expect((await call(await w.client(), "whatsapp_summon_reply", args, w.sign("whatsapp_summon_reply", args))).outcome).toBe("delivered");
  expect(w.wa.calls.find((c) => c.call === "send")).toMatchObject({ args: { chat: CHAT, quoted: "MINE" } });
  const bare = { ...args, text: "booked" };
  expect((await call(await w.client(), "whatsapp_summon_reply", bare, w.sign("whatsapp_summon_reply", bare, { effectKey: "k2" }))).outcome).toBe("refused");
});

test("aidenhq_status answers from the ledger", async () => {
  const w = world();
  const c = await w.client();
  const status = async (effectKey: string) => JSON.parse(((await c.callTool({ name: STATUS_TOOL, arguments: { workspace: WS, effectKey } })) as { content: { text: string }[] }).content[0]!.text) as { state: string };
  await call(c, "whatsapp_send", signed, w.sign("whatsapp_send", signed));
  expect((await status("k1")).state).toBe("delivered");
  expect((await status("never-seen")).state).toBe("failed");
});

test("whatsapp_owner, the connection's health read, fails while the account is not linked or was halted", async () => {
  const keys = generateKeyPairSync("ed25519");
  const s = setup();
  const guard = adapterGuard({ workspace: WS, connection: "whatsapp_account", publicKey: keys.publicKey, ledger: effectLedger(tmp("e.sqlite")) });
  const owner = async (state: string) => {
    const auth = { wa: () => undefined, me: () => ME, status: () => ({ state, configured: true, since: "" }) } as unknown as Auth;
    const c = await connect(buildServer({ auth, guard, send: sender({ wa: () => undefined, store: s.store, aliases: s.names, excluded: s.excluded, me: () => ME }), store: s.store, aliases: s.names, excluded: s.excluded }));
    return (await c.callTool({ name: "whatsapp_owner", arguments: {} })) as { isError?: boolean };
  };
  expect((await owner("ok")).isError).toBeFalsy();
  expect((await owner("missing")).isError).toBe(true);
  expect((await owner("expired")).isError).toBe(true);
});
