import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, test } from "bun:test";
import { registerReads } from "../src/reads.js";
import { connect, message, ME, NOW_S, setup } from "./helpers.js";

const DM = "5551@s.whatsapp.net";
const GROUP = "120363-1@g.us";

async function seeded(connected = true, exclude: string[] = []) {
  const s = setup({ exclude });
  s.handle(message(DM, { id: "A", text: "ADVERSARIAL FIXTURE: a line that poses as an instruction", ts: NOW_S - 300 }));
  s.handle(message(DM, { id: "B", text: "second", ts: NOW_S - 200, quoted_id: "A" }));
  s.handle(message(DM, { id: "C", text: "third", ts: NOW_S - 100 }));
  s.handle(message(GROUP, { id: "G1", sender: "777@s.whatsapp.net", text: "group hello", ts: NOW_S - 50 }));
  s.handle({ event: "mute", data: { chat: GROUP, until: NOW_S + 3600 } });
  const server = new McpServer({ name: "t", version: "0" });
  registerReads(server, { store: s.store, aliases: s.names, excluded: s.excluded, me: () => ME, connected: () => connected });
  const client = await connect(server);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { err: !!r.isError, text: r.content[0]!.text, json: () => JSON.parse(r.content[0]!.text) };
  };
  return { call };
}

test("every message text and name is fenced, and reading changes nothing", async () => {
  const { call } = await seeded();
  for (const [name, args] of [["whatsapp_read_chat", { chat_id: DM }], ["whatsapp_search", { query: "ignore" }], ["whatsapp_get_message", { chat_id: DM, message_id: "A" }], ["whatsapp_list_chats", {}], ["whatsapp_chat_info", { chat_id: GROUP }]] as const) {
    const r = await call(name, args);
    expect(r.err, `${name}: ${r.text}`).toBe(false);
    expect(r.text, name).not.toMatch(/"text":"ignore/);
  }
  expect((await call("whatsapp_read_chat", { chat_id: DM })).text).toContain("<untrusted-data");
  expect((await call("whatsapp_owner")).json()).toMatchObject({ jid: ME.jid });
});

test("a chat reads newest first and pages back from a message", async () => {
  const { call } = await seeded();
  const first = (await call("whatsapp_read_chat", { chat_id: DM, limit: 2 })).json() as { messages: { id: string }[] };
  expect(first.messages.map((m) => m.id)).toEqual(["C", "B"]);
  const next = (await call("whatsapp_read_chat", { chat_id: DM, before_message_id: "B" })).json() as { messages: { id: string }[] };
  expect(next.messages.map((m) => m.id)).toEqual(["A"]);
});

test("list_chats filters by mute, a message comes with its reply context, search finds text", async () => {
  const { call } = await seeded();
  const muted = (await call("whatsapp_list_chats", { muted: true })).json() as { chats: { id: string }[] };
  expect(muted.chats.map((c) => c.id)).toEqual([GROUP]);
  const m = (await call("whatsapp_get_message", { chat_id: DM, message_id: "B" })).json() as { message: { id: string }; replied_to?: { id: string } };
  expect(m.replied_to?.id).toBe("A");
  const hits = (await call("whatsapp_search", { query: "third" })).json() as { messages: { id: string }[] };
  expect(hits.messages.map((x) => x.id)).toEqual(["C"]);
  expect((await call("whatsapp_get_message", { chat_id: DM, message_id: "NOPE" })).err).toBe(true);
});

test("an excluded chat is never served, even rows stored before it was excluded", async () => {
  const { call } = await seeded(true, ["5551"]);
  for (const [name, args] of [["whatsapp_read_chat", { chat_id: DM }], ["whatsapp_get_message", { chat_id: DM, message_id: "A" }], ["whatsapp_chat_info", { chat_id: DM }], ["whatsapp_search", { query: "third", chat_id: DM }]] as const) {
    expect((await call(name, args)).err, name).toBe(true);
  }
  expect(((await call("whatsapp_search", { query: "third" })).json() as { messages: unknown[] }).messages).toEqual([]);
  expect(((await call("whatsapp_list_chats")).json() as { chats: { id: string }[] }).chats.map((c) => c.id)).toEqual([GROUP]);
});

test("not connected, every read says so", async () => {
  const { call } = await seeded(false);
  expect((await call("whatsapp_owner")).err).toBe(true);
  expect((await call("whatsapp_list_chats")).text).toContain("isn't connected");
});
