import { expect, test } from "bun:test";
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

test("a chat stored under a LID before the pair was known is purged when the pair shows it is excluded", () => {
  const s = setup({ exclude: ["4915550003"] });
  s.handle(message("lid777@lid", { id: "P1", sender: "lid777@lid", text: "stored before the pair" }));
  expect(stored(s.store, "lid777@lid")).toBe(1);
  s.handle(message("lid777@lid", { id: "P2", sender: "lid777@lid", sender_alt: "4915550003@s.whatsapp.net", text: "now identifiable" }));
  expect(stored(s.store, "lid777@lid") + stored(s.store, "4915550003@s.whatsapp.net")).toBe(0);
  expect(s.store.db.prepare(`SELECT COUNT(*) AS n FROM chat`).get()).toEqual({ n: 0 });
});

test("status updates and channels are dropped; history inside the window is stored, older is not", () => {
  const s = setup();
  s.handle(message("status@broadcast", { id: "S1" }));
  s.handle(message("1203@newsletter", { id: "N1" }));
  s.handle({ event: "history", data: { messages: [message("5551@s.whatsapp.net", { id: "H1", ts: NOW_S - 86_400 }).data, message("5551@s.whatsapp.net", { id: "H2", ts: NOW_S - 40 * 86_400 }).data], progress: 50 } });
  expect(stored(s.store, "status@broadcast") + stored(s.store, "1203@newsletter")).toBe(0);
  expect(stored(s.store, "5551@s.whatsapp.net")).toBe(1);
});

test("learning that a LID is a phone JID moves the messages stored under the LID", () => {
  const s = setup();
  s.handle(message("abc999@lid", { id: "L1", sender: "abc999@lid", text: "before the pair" }));
  expect(stored(s.store, "abc999@lid")).toBe(1);
  s.handle(message("abc999@lid", { id: "L2", sender: "abc999@lid", sender_alt: "4915550002@s.whatsapp.net", text: "after" }));
  expect(stored(s.store, "abc999@lid")).toBe(0);
  expect(stored(s.store, "4915550002@s.whatsapp.net")).toBe(2);
  expect(s.store.db.prepare(`SELECT sender FROM message WHERE id = 'L1'`).get()).toEqual({ sender: "4915550002@s.whatsapp.net" });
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

test("a revoke that arrives before its message leaves a tombstone, so the message never shows when history lands", () => {
  const s = setup();
  const chat = "5551@s.whatsapp.net";
  s.handle({ event: "message", data: { chat, id: "R1", sender: chat, from_me: false, ts: NOW_S - 10, is_revoke: true, revoke_target: "LATE" } });
  s.handle({ event: "history", data: { messages: [message(chat, { id: "LATE", ts: NOW_S - 86_400 }).data] } });
  expect(s.store.db.prepare(`SELECT deleted FROM message WHERE id = 'LATE'`).get()).toEqual({ deleted: 1 });
});

test("mute, archive, names and a group's size are kept for the tools", () => {
  const s = setup();
  const group = "120363-1@g.us";
  s.handle(message(group, { id: "G1", sender: "5551@s.whatsapp.net" }));
  s.handle({ event: "mute", data: { chat: group, until: NOW_S + 3600 } });
  s.handle({ event: "archive", data: { chat: group, on: true } });
  s.handle({ event: "group_members", data: { jid: group, members: ["a@s.whatsapp.net", "b@s.whatsapp.net"] } });
  s.handle({ event: "contact", data: { jid: "5551@s.whatsapp.net", name: "Ravi" } });
  expect(s.store.db.prepare(`SELECT muted_until, archived, member_count FROM chat WHERE jid = ?`).get(group)).toEqual({ muted_until: NOW_S + 3600, archived: 1, member_count: 2 });
  expect(s.store.db.prepare(`SELECT name FROM contact WHERE jid = '5551@s.whatsapp.net'`).get()).toEqual({ name: "Ravi" });
});

test("a group stored without a name is asked of wa once", async () => {
  const s = setup({ answers: { group_info: () => ({ name: "Ops", members: [1, 2, 3] }) } });
  s.handle(message("120363-2@g.us", { id: "G1", sender: "5551@s.whatsapp.net" }));
  await new Promise((r) => setTimeout(r, 10));
  expect(s.wa.calls.filter((c) => c.call === "group_info")).toHaveLength(1);
  expect(s.store.db.prepare(`SELECT name, member_count FROM chat WHERE jid = '120363-2@g.us'`).get()).toEqual({ name: "Ops", member_count: 3 });
});
