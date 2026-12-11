// The send path end to end, over MCP: every write tool goes through `adapterGuard`, so an unsigned, altered, expired or unsigned-text
// call never reaches WhatsApp and a replay sends once. Authorizations are made as the kernel makes them (signSendAuth).
import { generateKeyPairSync } from "node:crypto";
import { adapterGuard, argsDigest, effectLedger, SendAnswer, signSendAuth, STATUS_TOOL, type SendAuth } from "@aidenhq/core-sdk/adapter";
import { expect, test } from "bun:test";
import type { Auth } from "../src/auth.js";
import { sender } from "../src/send.js";
import { buildServer } from "../src/server.js";
import { adapterContract } from "../../../../test/fakes/adapter-contract.ts";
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

const OTHERS = ["whatsapp_owner", "whatsapp_list_chats", "whatsapp_read_chat", "whatsapp_search", "whatsapp_get_message", "whatsapp_chat_info", "whatsapp_notices", STATUS_TOOL, "aidenhq_account"];
const WRITES: Record<string, Record<string, unknown>> = {
  send_notice: { text: "x" },
  whatsapp_delete_own: { chat_id: CHAT, message_id: "MINE" },
  whatsapp_edit_own: { chat_id: CHAT, message_id: "MINE", text: "x" },
  whatsapp_forward: { from_chat_id: "6@s.whatsapp.net", chat_id: CHAT, message_id: "M1" },
  whatsapp_react: { chat_id: CHAT, message_id: "MINE", emoji: "👍" },
  whatsapp_reply: { chat_id: CHAT, reply_to_message_id: "MINE", text: "x" },
  whatsapp_send: { chat_id: CHAT, text: "x" },
  whatsapp_summon_reply: { conversation: `whatsapp_account|a|${CHAT}|`, message: `${CHAT}:MINE`, text: "x" },
  whatsapp_summon_react: { conversation: `whatsapp_account|a|${CHAT}|`, message: `${CHAT}:MINE`, emoji: "eyes" },
};

adapterContract({
  name: "whatsapp",
  workspace: WS,
  connection: "whatsapp_account",
  signature: SIG,
  async make() {
    const w = world();
    const c = await w.client();
    return {
      call: (tool, args, token) => call(c, tool, args, token),
      sign: (tool, args, o) => w.sign(tool, args, o),
      vendorCalls: w.sent,
      tools: async () => (await c.listTools()).tools.map((x) => x.name),
    };
  },
  send: "whatsapp_send",
  reply: "whatsapp_reply",
  forward: "whatsapp_forward",
  text: (text) => ({ chat_id: CHAT, text }),
  elsewhere: { chat_id: "6@s.whatsapp.net", text: `hello\n\n${SIG}` },
  forwardArgs: WRITES.whatsapp_forward!,
  nonWrites: OTHERS,
  writes: WRITES,
  signedTools: [
    ["whatsapp_reply", { chat_id: CHAT, reply_to_message_id: "MINE", text: `x\n\n${SIG}` }],
    ["whatsapp_edit_own", { chat_id: CHAT, message_id: "MINE", text: `x\n\n${SIG}` }],
  ],
  bareTools: [
    ["whatsapp_react", { chat_id: CHAT, message_id: "MINE", emoji: "👍" }],
    ["whatsapp_delete_own", { chat_id: CHAT, message_id: "MINE" }],
    ["send_notice", { text: "approval needed", kind: "decision", task: "t1", questions: ["Yes", "No"], decision: { write: "w", id: "d" } }], // a notice to the owner carries no signature
  ],
  async ownerFails(state) {
    const keys = generateKeyPairSync("ed25519");
    const s = setup();
    const guard = adapterGuard({ workspace: WS, connection: "whatsapp_account", publicKey: keys.publicKey, ledger: effectLedger(tmp("e.sqlite")) });
    const auth = { wa: () => undefined, me: () => ME, status: () => ({ state, configured: true, since: "" }) } as unknown as Auth;
    const c = await connect(buildServer({ auth, guard, send: sender({ wa: () => undefined, store: s.store, aliases: s.names, excluded: s.excluded, me: () => ME }), store: s.store, aliases: s.names, excluded: s.excluded }));
    return ((await c.callTool({ name: "whatsapp_owner", arguments: {} })) as { isError?: boolean }).isError === true;
  },
});

test("a reaction carries one emoji and nothing else", async () => {
  const w = world();
  const c = await w.client();
  for (const [emoji, ok] of [["👍", true], ["👨\u200D👩\u200D👧", true], ["thanks", false], ["👍 ok", false]] as const) {
    const args = { chat_id: CHAT, message_id: "MINE", emoji };
    const r = (await c.callTool({ name: "whatsapp_react", arguments: args, _meta: { "aidenhq/auth": w.sign("whatsapp_react", args, { effectKey: `r-${emoji}` }) } })) as { isError?: boolean };
    expect(r.isError === true, emoji).toBe(!ok);
  }
  expect(w.wa.calls.filter((x) => x.call === "react")).toHaveLength(2);
});

test("the kernel's summoned reply quotes the message it names, in its chat, signed", async () => {
  const w = world();
  const args = { conversation: `whatsapp_account|a|${CHAT}|`, message: `${CHAT}:MINE`, text: `booked\n\n${SIG}` };
  expect((await call(await w.client(), "whatsapp_summon_reply", args, w.sign("whatsapp_summon_reply", args))).outcome).toBe("delivered");
  expect(w.wa.calls.find((c) => c.call === "send")).toMatchObject({ args: { chat: CHAT, quoted: "MINE" } });
  const bare = { ...args, text: "booked" };
  expect((await call(await w.client(), "whatsapp_summon_reply", bare, w.sign("whatsapp_summon_reply", bare, { effectKey: "k2" }))).outcome).toBe("refused");
});
