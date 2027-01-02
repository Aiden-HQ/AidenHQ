// The source's feed end to end on a scripted TDLib: updates become normalized updates, a read with `after` acknowledges, and the gentle backfill walks one chat at a time.
import { updateFeed } from "@aidenhq/core-sdk/adapter";
import { expect, test } from "bun:test";
import { excludedChats } from "../src/filter.js";
import { createIngest } from "../src/ingest.js";
import { openStore } from "../src/store.js";
import { TdError } from "../src/td.js";
import type * as Td from "../src/tdlib-types.js";
import type { Update } from "../src/updates.js";
import { FakeTd } from "./fake-td.js";
import { ME, log, tmp } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 1) / 1000;
const chat = (id: number, type: object = { _: "chatTypePrivate", user_id: id }, extra: object = {}) => ({ id, type, title: `chat ${id}`, notification_settings: { use_default_mute_for: false, mute_for: 0 }, chat_lists: [{ _: "chatListMain" }], last_message: { id: 100, date: T0 }, ...extra });
const msg = (id: number, o: Record<string, unknown> = {}) => ({ id, chat_id: 7, date: T0 + id, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 9 }, content: { _: "messageText", text: { _: "formattedText", text: `synthetic ${id}`, entities: [] } }, ...o });

function world(excluded: number[] = []) {
  const td = new FakeTd().on("getChat", (r: { chat_id: number }) => chat(r.chat_id)).on("getMessageLocally", { id: 1, is_outgoing: true }).on("getScopeNotificationSettings", { mute_for: 0 });
  const store = openStore(tmp("t.sqlite"));
  const feed = updateFeed(store.db);
  const ex = new Set(excluded);
  const ingest = createIngest({ td, store, feed, me: () => ME, excluded: ex, log });
  const updates = (after = 0): Update[] => feed.page(after, 100).updates as Update[]; // as: the page holds what ingest pushed
  return { ex, td, store, feed, ingest, updates, emit: (u: object) => ingest.handle({ _: "x", ...u }) };
}

test("a message becomes an update with the facts only TDLib knows", async () => {
  const w = world();
  await w.emit({ _: "updateNewMessage", message: msg(5, { reply_to: { _: "messageReplyToMessage", chat_id: 7, message_id: 1 }, content: { _: "messageText", text: { _: "formattedText", text: "hi @owner", entities: [{ offset: 3, length: 6, type: { _: "textEntityTypeMention" } }] } } }) });
  expect(w.updates()).toMatchObject([{ kind: "message", message_id: "5", text: "hi @owner", mentions_me: true, replies_to_me: true, thread_root_id: "1", from_owner: false, chat: { id: "7", type: "dm", muted: false } }]);
});

test("a private chat with a bot says so on the chat, whoever wrote the message", async () => {
  const w = world();
  await w.emit({ _: "updateUser", user: { id: 7, type: { _: "userTypeBot" }, first_name: "Helper" } });
  await w.emit({ _: "updateNewMessage", message: msg(5, { is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id } }) });
  expect(w.updates().at(-1)).toMatchObject({ kind: "message", bot: false, chat: { id: "7", bot: true } });
});

test("a pending send, a secret chat, an excluded chat and the login-code service give nothing", async () => {
  const w = world([8]);
  w.td.on("getChat", (r: { chat_id: number }) => chat(r.chat_id, r.chat_id === 6 ? { _: "chatTypeSecret" } : { _: "chatTypePrivate", user_id: 1 }));
  await w.emit({ _: "updateNewMessage", message: msg(5, { sending_state: { _: "messageSendingStatePending" } }) });
  await w.emit({ _: "updateNewMessage", message: msg(5, { chat_id: 6 }) });
  await w.emit({ _: "updateNewMessage", message: msg(5, { chat_id: 8 }) });
  await w.emit({ _: "updateNewMessage", message: msg(5, { sender_id: { _: "messageSenderUser", user_id: 777000 } }) });
  expect(w.updates()).toEqual([]);
});

test("a read with after acknowledges what came before, a repeat answers the same page, and a cursor from another queue resets", async () => {
  const w = world();
  for (const id of [1, 2, 3]) await w.emit({ _: "updateNewMessage", message: msg(id) });
  const first = w.feed.page(0, 2);
  expect(first.next).toBe("2");
  expect(w.feed.page(0, 2)).toEqual(first);
  expect(w.feed.page(2, 100).updates).toMatchObject([{ seq: 3 }]);
  expect(w.feed.page(0, 100).updates).toMatchObject([{ seq: 3 }]);
  expect(w.feed.page(99, 100)).toEqual({ updates: [], next: "3", reset: true });
});

test("the chats the release passes in TELEGRAM_EXCLUDE_CHATS are never stored: their messages reach neither the feed nor the message table", async () => {
  const w = world([...excludedChats("12, -100345,not-an-id,")]);
  expect([...w.ex].sort()).toEqual([-100345, 12]);
  w.td.on("getChat", (r: { chat_id: number }) => chat(r.chat_id));
  await w.emit({ _: "updateNewMessage", message: msg(5, { chat_id: -100345 }) });
  await w.emit({ _: "updateNewMessage", message: msg(6, { chat_id: 12 }) });
  await w.emit({ _: "updateNewMessage", message: msg(7, { chat_id: 13 }) });
  expect(w.updates().map((u) => (u as { chat: { id: string } }).chat.id)).toEqual(["13"]);
  expect(w.store.db.prepare("select chat_id from msg order by chat_id").all()).toEqual([{ chat_id: 13 }]);
});

test("a conversation deleted for both sides is purged from the source, not only the messages TDLib still held", async () => {
  const w = world();
  for (const id of [5, 6]) await w.emit({ _: "updateNewMessage", message: msg(id) });
  await w.ingest.purged(7);
  expect(w.updates().at(-1)).toMatchObject({ kind: "purge", chat: { id: "7", type: "dm" } });
  expect(w.store.db.prepare("select message_id, gone from msg where chat_id = 7 order by message_id").all()).toEqual([{ message_id: 5, gone: 1 }, { message_id: 6, gone: 1 }]);
});

test("a purge uses the chat captured before the delete, never a getChat after it", async () => {
  const w = world();
  for (const id of [5, 6]) await w.emit({ _: "updateNewMessage", message: msg(id) });
  const before = await w.td.invoke<Td.chat>({ _: "getChat", chat_id: 7 });
  // deleteChatHistory removed the chat from the list: TDLib no longer answers for it.
  w.td.on("getChat", () => {
    throw new TdError(400, "CHAT_NOT_FOUND");
  });
  await w.ingest.purged(7, before);
  expect(w.updates().at(-1)).toMatchObject({ kind: "purge", chat: { id: "7", type: "dm" } });
  expect(w.store.db.prepare("select message_id, gone from msg where chat_id = 7 order by message_id").all()).toEqual([{ message_id: 5, gone: 1 }, { message_id: 6, gone: 1 }]);
});

test("a reply names whom it replies to, and the users the text tags by name, never the owner", async () => {
  const w = world();
  w.td.on("getMessageLocally", (r: { message_id: number }) => ({ ...msg(r.message_id), sender_id: { _: "messageSenderUser", user_id: r.message_id === 1 ? 31 : ME.user_id } }));
  const tagged = { _: "messageText", text: { _: "formattedText", text: "ask them", entities: [{ offset: 0, length: 3, type: { _: "textEntityTypeMentionName", user_id: 32 } }, { offset: 4, length: 4, type: { _: "textEntityTypeMentionName", user_id: ME.user_id } }] } };
  await w.emit({ _: "updateNewMessage", message: msg(5, { reply_to: { _: "messageReplyToMessage", chat_id: 7, message_id: 1 }, content: tagged }) });
  await w.emit({ _: "updateNewMessage", message: msg(6, { reply_to: { _: "messageReplyToMessage", chat_id: 7, message_id: 2 } }) });
  expect(w.updates()).toMatchObject([{ message_id: "5", reply_to_sender: "31", mentioned: ["32"] }, { message_id: "6", reply_to_sender: null, mentioned: [] }]);
});
