// What must stay true across a restart and a LID being paired with a phone number: the agent's own sends are told apart from the owner's, a chat keeps
// the identity it was first seen under, an observed edit or reaction is never dropped, and a queued message is kept as queued for a replay.
import { expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { aliases, settleAliases } from "../src/filter.js";
import { openStore } from "../src/store.js";
import { message, setup, tmp } from "./helpers.js";

const updates = (s: ReturnType<typeof setup>) => s.feed.page(0, 100).updates as Record<string, any>[]; // as: the queue holds what events pushed

test("an agent send's echo after a restart is still the agent's, and the row is gone once it is queued", () => {
  const path = tmp("a.sqlite");
  const first = setup({ store: openStore(path) });
  first.store.sends.begin("5551@s.whatsapp.net", "S1"); // wa was called, then the adapter went down before the stored copy
  first.store.db.close();
  const second = setup({ store: openStore(path) });
  second.handle(message("5551@s.whatsapp.net", { id: "S1", from_me: true, text: "hi -- Aiden" }));
  second.handle(message("5551@s.whatsapp.net", { id: "O1", from_me: true, text: "mine" }));
  expect(updates(second).filter((u) => u.kind === "message").map((u) => [u.message_id, u.agent_sent])).toEqual([["S1", true], ["O1", false]]);
  expect(second.store.db.prepare("SELECT COUNT(*) AS n FROM agent_send").get()).toEqual({ n: 0 });
});

test("a chat keeps the key it was first seen under when its LID is paired with a phone number; both addresses reach the same key", () => {
  const s = setup();
  s.handle(message("abc@lid", { id: "A1", sender: "abc@lid" }));
  s.handle(message("abc@lid", { id: "A2", sender: "abc@lid", sender_alt: "5551@s.whatsapp.net" }));
  s.handle(message("5551@s.whatsapp.net", { id: "A3" }));
  const chats = updates(s).filter((u) => u.kind === "message").map((u) => [u.message_id, u.chat.jid, u.chat.key]);
  expect(chats).toEqual([["A1", "abc@lid", "abc@lid"], ["A2", "5551@s.whatsapp.net", "abc@lid"], ["A3", "5551@s.whatsapp.net", "abc@lid"]]);
});

test("two chats first seen apart and paired later become one: the older key wins and the other is an address of it", () => {
  const s = setup();
  s.handle(message("5551@s.whatsapp.net", { id: "P1" }));
  s.handle(message("abc@lid", { id: "L1", sender: "abc@lid" }));
  s.handle(message("abc@lid", { id: "L2", sender: "abc@lid", sender_alt: "5551@s.whatsapp.net" }));
  const keys = updates(s).filter((u) => u.kind === "message").map((u) => [u.message_id, u.chat.key]);
  expect(keys).toEqual([["P1", "5551@s.whatsapp.net"], ["L1", "abc@lid"], ["L2", "5551@s.whatsapp.net"]]);
  s.handle({ event: "message", data: { chat: "5551@s.whatsapp.net", id: "R1", sender: "5551@s.whatsapp.net", from_me: false, ts: 300, is_revoke: true, revoke_target: "P1" } });
  expect(updates(s).find((u) => u.kind === "revoke")).toMatchObject({ chat: { key: "5551@s.whatsapp.net" }, lids: ["abc@lid"] });
});

test("an install from before the key merges what a LID left beside the phone number's rows, a revoke winning, and pins the chat to its rows' key", () => {
  const path = tmp("c.sqlite");
  const old = setup({ store: openStore(path) });
  old.store.db.exec(`
    INSERT INTO alias (lid, phone) VALUES ('abc@lid', '5551@s.whatsapp.net');
    INSERT INTO chat (jid, kind) VALUES ('5551@s.whatsapp.net', 'dm'), ('abc@lid', 'dm');
    INSERT INTO message (chat, id, ts, text) VALUES ('5551@s.whatsapp.net', 'X1', 1, 'kept'), ('abc@lid', 'X1', 1, 'left behind');
    INSERT INTO message (chat, id, ts, text, deleted) VALUES ('5551@s.whatsapp.net', 'X2', 1, 'revoked on the other side', 0), ('abc@lid', 'X2', 1, NULL, 1);
  `);
  old.store.db.close();
  const db = openStore(path);
  settleAliases(db, aliases(db));
  expect(db.db.prepare("SELECT chat, id, text, deleted FROM message ORDER BY id, chat").all()).toEqual([
    { chat: "5551@s.whatsapp.net", id: "X1", text: "kept", deleted: 0 },
    { chat: "5551@s.whatsapp.net", id: "X2", text: null, deleted: 1 },
  ]);
  expect(db.db.prepare("SELECT jid, key FROM chat_key ORDER BY jid").all()).toEqual([{ jid: "5551@s.whatsapp.net", key: "5551@s.whatsapp.net" }, { jid: "abc@lid", key: "5551@s.whatsapp.net" }]);
});

test("an early edit waits for its message, a same-second edit is queued, a redelivery changes nothing, and the stored row takes the latest", () => {
  const s = setup();
  const chat = "5551@s.whatsapp.net";
  const edit = (id: string, text: string, ts: number) => s.handle({ event: "message", data: { chat, id, sender: chat, from_me: false, ts, text, is_edit: true, edit_target: "M1" } });
  edit("E0", "early", 90); // before M1 is stored: held, so the row it makes is never a partial one
  expect(updates(s)).toEqual([]);
  s.handle(message(chat, { id: "M1", text: "first", ts: 100 }));
  edit("E1", "second", 200);
  edit("E2", "third", 200); // the same second, arriving later
  edit("E1", "second", 200); // E1 redelivered: it must not roll the row back
  s.handle({ event: "message", data: { chat, id: "RX", sender: chat, from_me: false, ts: 210, reaction: { target: "NOT-YET", emoji: "+" } } });
  const kinds = updates(s).map((u) => u.kind);
  expect(kinds.slice(0, 2)).toEqual(["message", "edit"]); // the held edit follows its message
  const edits = updates(s).filter((u) => u.kind === "edit");
  expect(edits.map((u) => u.text)).toEqual(["early", "second", "third"]);
  expect(new Set(edits.map((u) => u.revision)).size).toBe(3);
  expect(s.store.db.prepare("SELECT text FROM message WHERE id = 'M1'").get()).toEqual({ text: "third" });
  expect(JSON.parse((s.store.db.prepare("SELECT update_body FROM message WHERE id = 'M1'").get() as { update_body: string }).update_body)).toMatchObject({ text: "third" }); // as: the column read
  expect(updates(s).filter((u) => u.kind === "reaction")).toHaveLength(1);
});

test("a revoke scrubs the retained body, and an edit after two pins merged names the row the message made", () => {
  const s = setup();
  s.handle(message("abc@lid", { id: "L1", sender: "abc@lid", text: "secret" }));
  s.handle(message("5551@s.whatsapp.net", { id: "P1" }));
  s.handle(message("abc@lid", { id: "L2", sender: "abc@lid", sender_alt: "5551@s.whatsapp.net" })); // the pins merge: 5551 is older and wins
  s.handle({ event: "message", data: { chat: "abc@lid", id: "E1", sender: "abc@lid", from_me: false, ts: 500, text: "edited", is_edit: true, edit_target: "L1" } });
  expect(updates(s).find((u) => u.kind === "edit")).toMatchObject({ message_id: "L1", chat: { key: "abc@lid" } }); // L1 was stored under its first key
  s.handle({ event: "message", data: { chat: "abc@lid", id: "R1", sender: "abc@lid", from_me: false, ts: 600, is_revoke: true, revoke_target: "L1" } });
  expect(s.store.db.prepare("SELECT text, update_body FROM message WHERE id = 'L1'").get()).toEqual({ text: null, update_body: null });
});

test("updates an earlier adapter queued are completed, not lost, when the file is opened", () => {
  const path = tmp("q.sqlite");
  const old = openStore(path);
  old.db.prepare("INSERT INTO updates (body) VALUES (?)").run(JSON.stringify({ kind: "edit", chat: { jid: "5551@s.whatsapp.net", type: "dm", name: null, muted: false, archived: false, member_count: null }, message_id: "M1", text: "x", at: "2026-12-01T00:00:00.000Z" }));
  old.db.close();
  const body = openStore(path).db.prepare("SELECT body FROM updates").get() as { body: string }; // as: the queue's column
  expect(JSON.parse(body.body)).toMatchObject({ chat: { key: "5551@s.whatsapp.net" }, revision: "queued-1" });
});

test("a message is kept as it was queued, so a replay carries its routing; an older file gains the column", () => {
  const path = tmp("e.sqlite");
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE message (chat TEXT NOT NULL, id TEXT NOT NULL, sender TEXT, from_me INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL, text TEXT, quoted_id TEXT, media_kind TEXT, edited_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (chat, id))");
  old.close();
  const s = setup({ store: openStore(path) });
  s.handle(message("1203-1@g.us", { id: "G1", text: "hello" }));
  const body = JSON.parse((s.store.db.prepare("SELECT update_body FROM message WHERE id = 'G1'").get() as { update_body: string }).update_body); // as: the column read
  expect(body).toMatchObject({ kind: "message", message_id: "G1", text: "hello", chat: { jid: "1203-1@g.us", key: "1203-1@g.us" } });
});
