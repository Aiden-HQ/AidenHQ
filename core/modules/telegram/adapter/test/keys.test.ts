// What must stay true across a restart and a replaced queue file: the agent's own sends are told apart from the owner's, an edit's identity is its
// edit time and text (not the queue's number), reactions are not re-announced, and a chat's read-back progress is the adapter's own.
import { updateFeed } from "@aidenhq/core-sdk/adapter";
import { expect, test } from "bun:test";
import { createIngest, revisionOf } from "../src/ingest.js";
import { backoffMs, chatStates } from "../src/readback.js";
import { sender, confirmations } from "../src/send.js";
import { openStore } from "../src/store.js";
import { TdError } from "../src/td.js";
import type { Update } from "../src/updates.js";
import { DatabaseSync } from "node:sqlite";
import { FakeTd } from "./fake-td.js";
import { ME, log, tmp } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 1) / 1000;
const chat = (id: number) => ({ id, type: { _: "chatTypePrivate", user_id: id }, title: `chat ${id}`, notification_settings: { use_default_mute_for: false, mute_for: 0 }, chat_lists: [{ _: "chatListMain" }], last_message: { id: 100, date: T0 } });
const text = (t: string) => ({ _: "messageText", text: { _: "formattedText", text: t, entities: [] } });
const out = (id: number, t: string) => ({ id, chat_id: 7, date: T0 + id, is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id }, content: text(t) });

/** One adapter file, opened again as a restart does. */
function boot(path: string) {
  const td = new FakeTd().on("getChat", (r: { chat_id: number }) => chat(r.chat_id)).on("getScopeNotificationSettings", { mute_for: 0 });
  const store = openStore(path);
  const feed = updateFeed(store.db);
  const ingest = createIngest({ td, store, feed, me: () => ME, excluded: new Set(), log });
  const updates = (): Update[] => feed.page(0, 100).updates as Update[]; // as: the page holds what ingest pushed
  return { td, store, feed, ingest, updates, emit: (u: object) => ingest.handle({ _: "x", ...u }) };
}

test("an agent send whose confirmation arrives after a restart is still the agent's, and is never an owner message", async () => {
  const path = tmp("a.sqlite");
  const first = boot(path);
  const id = first.store.sends.begin(7, "k1", "hi -- Aiden");
  first.store.sends.sent(id, 900); // sendMessage answered, then the adapter went down before TDLib confirmed
  first.store.db.close();

  const second = boot(path);
  await second.emit({ _: "updateMessageSendSucceeded", old_message_id: 900, message: out(1000, "hi -- Aiden") });
  expect(second.updates()).toMatchObject([{ kind: "message", message_id: "1000", agent_sent: true }]);
  // Consumed with its message: a later message of the owner in this chat is the owner's.
  await second.emit({ _: "updateNewMessage", message: out(1001, "mine") });
  expect(second.updates()[1]).toMatchObject({ message_id: "1001", agent_sent: false, from_owner: true });
});

test("an agent send still open marks the chat's unmatched outgoing messages unresolved, never the owner's words, until the kernel settles it", async () => {
  const w = boot(tmp("b.sqlite"));
  w.store.sends.begin(7, "k2", "the agent text"); // crashed before the temporary id was kept: only the intent exists
  await w.emit({ _: "updateNewMessage", message: out(5, "an echo or the owner, nobody can tell") });
  expect(w.updates()[0]).toMatchObject({ from_owner: false, attribution: "unresolved", agent_sent: false });
  w.store.sends.settle("k2");
  await w.emit({ _: "updateNewMessage", message: out(6, "the owner again") });
  expect(w.updates()[1]).toMatchObject({ from_owner: true, agent_sent: false });
  expect(w.updates()[1]).not.toHaveProperty("attribution");
});

test("a send Telegram refused leaves no intent behind, one that timed out keeps it", async () => {
  const path = tmp("c.sqlite");
  const w = boot(path);
  const done = confirmations(async () => undefined);
  const fake = new FakeTd()
    .on("getChat", { id: -1, title: "T", type: { _: "chatTypeSupergroup", is_channel: false } })
    .on("sendMessage", (r: { chat_id: number }) => {
      queueMicrotask(() => done.handle({ _: "updateMessageSendFailed", old_message_id: 900, message: { id: 900, chat_id: r.chat_id }, error: { code: 400, message: "CHAT_WRITE_FORBIDDEN" } }));
      return { id: 900, chat_id: r.chat_id };
    });
  const send = sender({ td: () => fake, me: () => ME, excluded: new Set(), confirmations: done, sends: w.store.sends, timeoutMs: 50 });
  expect((await send.dispatch("send", { chat_id: "-1", text: "hi" }, "k3")).outcome).toBe("failed");
  expect(w.store.db.prepare("select count(*) as n from agent_send").get()).toEqual({ n: 0 });
  fake.on("sendMessage", { id: 901, chat_id: -1 });
  expect((await send.dispatch("send", { chat_id: "-1", text: "hi" }, "k4")).outcome).toBe("unknown");
  expect(w.store.db.prepare("select count(*) as n from agent_send").get()).toEqual({ n: 1 });
});

test("an edit is named by its edit time and text: two edits in one second differ, a redelivery is the same, and the queue's number plays no part", async () => {
  const w = boot(tmp("d.sqlite"));
  await w.emit({ _: "updateNewMessage", message: { ...out(5, "v1"), is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 9 } } });
  const edit = async (t: string, at: number) => {
    w.td.on("getMessageLocally", { ...out(5, t), edit_date: at });
    await w.emit({ _: "updateMessageContent", chat_id: 7, message_id: 5, new_content: text(t) });
  };
  await edit("v2", T0 + 10);
  await edit("v3", T0 + 10);
  await edit("v3", T0 + 10);
  const revs = w.updates().flatMap((u) => (u.kind === "edit" ? [u.revision] : []));
  expect(revs).toEqual([revisionOf(T0 + 10, "v2"), revisionOf(T0 + 10, "v3"), revisionOf(T0 + 10, "v3")]);
  expect(new Set(revs).size).toBe(2);
  // The same edit read after a replaced queue file (its numbers start over) has the same revision.
  const again = boot(tmp("e.sqlite"));
  await again.emit({ _: "updateNewMessage", message: { ...out(5, "v1"), is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 9 } } });
  again.td.on("getMessageLocally", { ...out(5, "v2"), edit_date: T0 + 10 });
  await again.emit({ _: "updateMessageContent", chat_id: 7, message_id: 5, new_content: text("v2") });
  expect(again.updates().find((u) => u.kind === "edit")).toMatchObject({ revision: revs[0] });
});

test("a reaction already announced is not announced again after a restart", async () => {
  const path = tmp("f.sqlite");
  const info = { reactions: { reactions: [{ type: { _: "reactionTypeEmoji", emoji: "👍" }, total_count: 1, is_chosen: false }] } };
  const first = boot(path);
  await first.emit({ _: "updateNewMessage", message: { ...out(5, "v1"), is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 9 } } });
  await first.emit({ _: "updateMessageInteractionInfo", chat_id: 7, message_id: 5, interaction_info: info });
  first.store.db.close();
  const second = boot(path);
  await second.emit({ _: "updateMessageInteractionInfo", chat_id: 7, message_id: 5, interaction_info: info });
  expect(second.updates().filter((u) => u.kind === "reaction")).toHaveLength(1);
});

test("a chat's checkpoint moves only when its read-back completes; a failing chat waits alone, and an older file gains the new columns", () => {
  const path = tmp("g.sqlite");
  // An adapter file from before: msg without the new columns.
  const old = new DatabaseSync(path);
  old.exec("create table msg (chat_id integer not null, message_id integer not null, root_id integer not null, outgoing integer not null, primary key (chat_id, message_id)); insert into msg values (7, 1, 1, 0)");
  old.close();
  const store = openStore(path);
  expect(store.db.prepare("select date, edit_date, react_hash, agent from msg").get()).toEqual({ date: 0, edit_date: 0, react_hash: "", agent: 0 });
  const s = chatStates(store.db);
  s.seed(7, 50, T0);
  s.seed(7, 90, T0 + 40); // a chat seen again keeps what was proven
  expect(s.get(7)).toMatchObject({ checkpoint_id: 50 });
  s.walk(7, 20);
  expect(s.get(7)).toMatchObject({ checkpoint_id: 50, walk_from: 20 });
  s.advance(7, 90, T0 + 40);
  expect(s.get(7)).toMatchObject({ checkpoint_id: 90, walk_from: 0 });
  s.seed(8, 5, T0);
  expect(s.fail(8, 1_000)).toBe(1);
  expect(s.fail(8, 1_000, 120)).toBe(2);
  expect(s.get(8)?.next_at).toBe(1_000 + 120_000);
  expect(s.due(1_000).map((c) => c.chat_id)).toEqual([7]);
  expect(backoffMs(30)).toBe(3_600_000);
  s.advance(8, 9, T0 + 1);
  expect(s.get(8)).toMatchObject({ fails: 0, next_at: 0 });
});

test("a failed read-back leaves the checkpoint where it was, so a later live message cannot raise the floor past what was missed", async () => {
  const w = boot(tmp("h.sqlite"));
  const msg = (id: number) => ({ id, chat_id: 7, date: T0 + id, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 9 }, content: text(`m${id}`) });
  const last = (id: number) => ({ ...chat(7), last_message: { id, date: T0 + id } });
  await w.emit({ _: "updateNewMessage", message: msg(5) });
  w.td.on("getChat", last(5));
  await w.ingest.reconcile(); // complete: everything up to 5 is queued
  expect(chatStates(w.store.db).get(7)).toMatchObject({ checkpoint_id: 5 });
  // Messages 6-8 arrive while the read-back cannot reach TDLib; then a live 9 raises the newest seen.
  w.td.on("getChat", () => { throw new TdError(500, "Timeout"); });
  await w.ingest.reconcile();
  await w.emit({ _: "updateNewMessage", message: msg(9) });
  expect(chatStates(w.store.db).get(7)).toMatchObject({ checkpoint_id: 5, fails: 1 });
  w.td.on("getChat", last(9));
  w.td.on("getChatHistory", { messages: [msg(9), msg(8), msg(7), msg(6), msg(5)] });
  await w.ingest.reconcile();
  expect(w.updates().flatMap((u) => (u.kind === "message" ? [u.message_id] : []))).toEqual(["5", "9", "6", "7", "8"]);
  expect(chatStates(w.store.db).get(7)).toMatchObject({ checkpoint_id: 9, fails: 0 });
});

test("an open intent whose text the next outgoing message repeats is closed with it: that message is never attested, and the owner's later ones are again theirs", async () => {
  const w = boot(tmp("i.sqlite"));
  w.store.sends.begin(7, "k5", "agent text -- Aiden"); // cut off before any id was kept
  await w.emit({ _: "updateNewMessage", message: out(5, "agent text -- Aiden") });
  await w.emit({ _: "updateNewMessage", message: out(6, "the owner") });
  const u = w.updates();
  expect(u[0]).toMatchObject({ from_owner: false, attribution: "unresolved" });
  expect(u[1]).toMatchObject({ from_owner: true });
});
