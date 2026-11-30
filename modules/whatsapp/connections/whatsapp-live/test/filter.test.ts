import { expect, test } from "bun:test";
import { message, NOW_S, setup } from "./helpers.js";

const stored = (s: ReturnType<typeof setup>, chat: string) => (s.store.db.prepare(`SELECT COUNT(*) AS n FROM message WHERE chat = ?`).get(chat) as { n: number }).n;

test("a muted group stores every message and wakes triage only for tagged or replied-to ones", async () => {
  const s = setup();
  const group = "120363-1@g.us";
  await s.ingest.handle({ event: "mute", data: { chat: group, until: NOW_S + 86_400 } });
  await s.ingest.handle(message(group, { id: "G1", sender: "5551@s.whatsapp.net", text: "anyone around?" }));
  await s.ingest.handle(message(group, { id: "G2", sender: "5551@s.whatsapp.net", text: "@owner can you look?", mentions: ["111@s.whatsapp.net"] }));
  await s.ingest.handle(message(group, { id: "G0", from_me: true, sender: "111@s.whatsapp.net", text: "my own words" }));
  await s.ingest.handle(message(group, { id: "G3", sender: "5551@s.whatsapp.net", text: "replying to you", quoted_id: "G0" }));
  await s.drain();
  expect(stored(s, group)).toBe(4);
  expect(s.events.map((e) => e.id.split(":")[1])).toEqual(["G2", "G0", "G3"]);
  expect(s.events[0]?.labels).toContain("mentions_me");
  expect(s.events[0]?.data).toMatchObject({ mentions_me: true, chat_type: "group" });
});

test("a LID-form chat matches an exclusion written as a phone number once the pair is known", async () => {
  const s = setup({ exclude: ["4915550001"] });
  // The sender's alternate JID teaches the pair; the chat is then excluded under either form.
  await s.ingest.handle(message("abc123@lid", { id: "X1", sender: "abc123@lid", sender_alt: "4915550001@s.whatsapp.net", text: "private" }));
  await s.ingest.handle(message("abc123@lid", { id: "X2", sender: "abc123@lid", text: "again" }));
  await s.drain();
  expect(stored(s, "abc123@lid") + stored(s, "4915550001@s.whatsapp.net")).toBe(0);
  expect(s.events).toHaveLength(0);
  // An ordinary DM is stored and wakes triage.
  await s.ingest.handle(message("5551@s.whatsapp.net", { id: "D1", text: "hi" }));
  await s.drain();
  expect(s.events).toHaveLength(1);
});

test("status updates and channels are no events; history is, marked as backfill, inside the window", async () => {
  const s = setup();
  await s.ingest.handle(message("status@broadcast", { id: "S1" }));
  await s.ingest.handle(message("1203@newsletter", { id: "N1" }));
  await s.ingest.handle({ event: "history", data: { messages: [message("5551@s.whatsapp.net", { id: "H1", ts: NOW_S - 86_400 }).data, message("5551@s.whatsapp.net", { id: "H2", ts: NOW_S - 40 * 86_400 }).data], progress: 50 } });
  await s.drain();
  expect(s.events.map((e) => [e.id, e.data?.backfill])).toEqual([["5551@s.whatsapp.net:H1", true]]);
  expect(stored(s, "5551@s.whatsapp.net")).toBe(1);
});

test("learning that a LID is a phone JID moves the messages stored under the LID", async () => {
  const s = setup();
  await s.ingest.handle(message("abc999@lid", { id: "L1", sender: "abc999@lid", text: "before the pair" }));
  expect(stored(s, "abc999@lid")).toBe(1);
  await s.ingest.handle(message("abc999@lid", { id: "L2", sender: "abc999@lid", sender_alt: "4915550002@s.whatsapp.net", text: "after" }));
  expect(stored(s, "abc999@lid")).toBe(0);
  expect(stored(s, "4915550002@s.whatsapp.net")).toBe(2);
  const sender = s.store.db.prepare(`SELECT sender FROM message WHERE id = 'L1'`).get() as { sender: string };
  expect(sender.sender).toBe("4915550002@s.whatsapp.net");
});
