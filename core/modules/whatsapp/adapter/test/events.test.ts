import { expect, test } from "bun:test";
import { exclusionEntries } from "../src/filter.js";
import { message, NOW_S, setup, stored } from "./helpers.js";

test("a DM is stored once, with its chat; a redelivery changes nothing", () => {
  const s = setup();
  expect(s.handle(message("5551@s.whatsapp.net", { id: "D1", text: "hi" }))).toBe(true);
  expect(s.handle(message("5551@s.whatsapp.net", { id: "D1", text: "hi" }))).toBe(false);
  expect(stored(s.store, "5551@s.whatsapp.net")).toBe(1);
  expect(s.store.db.prepare(`SELECT kind FROM chat WHERE jid = '5551@s.whatsapp.net'`).get()).toEqual({ kind: "dm" });
});

test("a LID-form chat matches an exclusion written as a phone number once the pair is known", () => {
  const s = setup({ exclude: ["4915550001"] });
  // The sender's alternate JID teaches the pair; the chat is then excluded under either form.
  s.handle(message("abc123@lid", { id: "X1", sender: "abc123@lid", sender_alt: "4915550001@s.whatsapp.net", text: "private" }));
  s.handle(message("abc123@lid", { id: "X2", sender: "abc123@lid", text: "again" }));
  expect(stored(s.store, "abc123@lid") + stored(s.store, "4915550001@s.whatsapp.net")).toBe(0);
  expect(s.handle(message("5551@s.whatsapp.net", { id: "D1", text: "hi" }))).toBe(true);
});

test("an edit changes the text once, a stale edit nothing; a revoke leaves a tombstone", () => {
  const s = setup();
  const chat = "5551@s.whatsapp.net";
  s.handle(message(chat, { id: "M1", text: "first", ts: 100 }));
  s.handle({ event: "message", data: { chat, id: "E1", sender: chat, from_me: false, ts: 200, text: "second", is_edit: true, edit_target: "M1" } });
  s.handle({ event: "message", data: { chat, id: "E0", sender: chat, from_me: false, ts: 150, text: "older", is_edit: true, edit_target: "M1" } });
  expect(s.store.db.prepare(`SELECT text, edited_at FROM message WHERE id = 'M1'`).get()).toEqual({ text: "second", edited_at: 200 });
  s.handle({ event: "message", data: { chat, id: "R1", sender: chat, from_me: false, ts: 300, is_revoke: true, revoke_target: "M1" } });
  expect(s.store.db.prepare(`SELECT text, deleted FROM message WHERE id = 'M1'`).get()).toEqual({ text: null, deleted: 1 });
  // An edit or a revoke of a message never stored is not a message.
  expect(stored(s.store, chat)).toBe(1);
});

// The module's source reads what these tests queue (`whatsapp_updates`); each change is queued in the transaction that stored it.
const updates = (s: ReturnType<typeof setup>, after = 0) => s.feed.page(after, 100).updates as Record<string, unknown>[]; // as: the queue holds what events pushed

test("a message is queued with the facts only the account knows: a reply to the owner, a mention, the chain's root, history", () => {
  const s = setup();
  s.handle(message("5551@s.whatsapp.net", { id: "M0", from_me: true, text: "my question" }));
  s.handle(message("5551@s.whatsapp.net", { id: "M1", quoted_id: "M0", text: "answer" }));
  s.handle(message("5551@s.whatsapp.net", { id: "M2", quoted_id: "M1", text: "and again" }));
  s.handle({ event: "history", data: { messages: [message("5551@s.whatsapp.net", { id: "H1", ts: NOW_S - 86_400 }).data] } });
  expect(updates(s).filter((u) => u.kind === "message")).toMatchObject([
    { message_id: "M0", outgoing: true, from_owner: true, replies_to_me: false, history: false, chat: { jid: "5551@s.whatsapp.net", type: "dm", muted: false } },
    { message_id: "M1", replies_to_me: true, thread_root_id: "M0" },
    { message_id: "M2", replies_to_me: false, thread_root_id: "M0" },
    { message_id: "H1", history: true },
  ]);
});

test("the chats the release passes in WHATSAPP_EXCLUDE_CHATS are never stored", () => {
  const s = setup({ exclude: exclusionEntries("4915550001, 4915550002@s.whatsapp.net,junk,") });
  expect(s.handle(message("4915550001@s.whatsapp.net", { id: "X1", text: "private" }))).toBe(false);
  expect(s.handle(message("4915550002@s.whatsapp.net", { id: "X2", text: "private" }))).toBe(false);
  expect(s.handle(message("4915550009@s.whatsapp.net", { id: "X3", text: "fine" }))).toBe(true);
  expect(stored(s.store, "4915550001@s.whatsapp.net")).toBe(0);
  expect(stored(s.store, "4915550002@s.whatsapp.net")).toBe(0);
  expect(stored(s.store, "4915550009@s.whatsapp.net")).toBe(1);
});

test("what the owner writes in the Aiden group is their message to Aiden, once; a notice's echo, history, a stranger's line and a line with no text are not", () => {
  const s = setup();
  const GROUP = "1203-9@g.us";
  s.store.setKv("aiden_chat", GROUP);
  // A notice the adapter sent: its echo comes back from the owner's own account.
  s.store.setKv("notice:N1", "1");
  expect(s.handle(message(GROUP, { id: "N1", from_me: true, text: "Aiden: a notice" }))).toBe(false);
  expect(s.handle(message(GROUP, { id: "O1", from_me: true, text: "  what is on today?  " }))).toBe(true);
  // A redelivery is not a second message; a quote names the message it answers.
  expect(s.handle(message(GROUP, { id: "O1", from_me: true, text: "what is on today?" }))).toBe(false);
  expect(s.handle(message(GROUP, { id: "O2", from_me: true, text: "yes", quoted_id: "N1" }))).toBe(true);
  expect(s.handle(message(GROUP, { id: "O3", from_me: false, text: "someone else" }))).toBe(false);
  // A forwarded line is someone else's words, and a notice's echo is ignored however often it is delivered.
  const forwarded = message(GROUP, { id: "F1", from_me: true, text: "forwarded words" });
  expect(s.handle({ ...forwarded, data: { ...forwarded.data, forwarded: true } })).toBe(false);
  expect(s.handle(message(GROUP, { id: "N1", from_me: true, text: "Aiden: a notice" }))).toBe(false);
  expect(s.handle(message(GROUP, { id: "O4", from_me: true, text: "" }))).toBe(false);
  s.handle({ event: "history", data: { messages: [message(GROUP, { id: "H1", from_me: true, text: "old" }).data], progress: 50 } });
  expect(updates(s)).toMatchObject([
    { kind: "owner_message", chat: GROUP, message_id: "O1", text: "what is on today?", reply_to_message_id: null },
    { kind: "owner_message", chat: GROUP, message_id: "O2", text: "yes", reply_to_message_id: "N1" },
  ]);
  expect(stored(s.store, GROUP)).toBe(0);
});
