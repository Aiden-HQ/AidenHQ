// The source's feed end to end on a scripted TDLib: updates become normalized updates, a read with `after` acknowledges, and the gentle backfill walks one chat at a time.
import { updateFeed } from "@aidenhq/core-sdk/adapter";
import { expect, test } from "bun:test";
import { excludedChats } from "../src/filter.js";
import { historyPage } from "../src/history.js";
import { createIngest } from "../src/ingest.js";
import { openStore } from "../src/store.js";
import { TdError } from "../src/td.js";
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
  const agentSends = new Set<string>();
  const ingest = createIngest({ td, store, feed, me: () => ME, excluded: ex, agentSends, log });
  const updates = (after = 0): Update[] => feed.page(after, 100).updates as Update[]; // as: the page holds what ingest pushed
  return { ex, td, store, feed, agentSends, ingest, updates, emit: (u: object) => ingest.handle({ _: "x", ...u }) };
}

test("a message becomes an update with the facts only TDLib knows", async () => {
  const w = world();
  await w.emit({ _: "updateNewMessage", message: msg(5, { reply_to: { _: "messageReplyToMessage", chat_id: 7, message_id: 1 }, content: { _: "messageText", text: { _: "formattedText", text: "hi @owner", entities: [{ offset: 3, length: 6, type: { _: "textEntityTypeMention" } }] } } }) });
  expect(w.updates()).toMatchObject([{ kind: "message", message_id: "5", text: "hi @owner", mentions_me: true, replies_to_me: true, thread_root_id: "1", from_owner: false, chat: { id: "7", type: "dm", muted: false } }]);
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

test("what arrived while the adapter was down is read back from history", async () => {
  const w = world();
  await w.emit({ _: "updateNewMessage", message: msg(5) });
  w.feed.page(1, 100);
  w.td.on("getChat", chat(7, undefined, { last_message: { id: 8, date: T0 + 8 } }));
  w.td.on("getChatHistory", { messages: [msg(8), msg(7), msg(6), msg(5)] });
  await w.ingest.reconcile();
  expect(w.updates(1).map((u) => (u.kind === "message" ? u.message_id : u.kind))).toEqual(["6", "7", "8"]);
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
