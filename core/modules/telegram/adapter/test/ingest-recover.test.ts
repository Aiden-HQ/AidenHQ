// A message whose update failed (a transient TDLib error) is read back from its chat's history before the next update,
// so a later message never raises the chat's recovery floor past it.
import { updateFeed } from "@aidenhq/core-sdk/adapter";
import { expect, test } from "bun:test";
import { createIngest } from "../src/ingest.js";
import { openStore } from "../src/store.js";
import { TdError } from "../src/td.js";
import type { Update } from "../src/updates.js";
import { FakeTd } from "./fake-td.js";
import { ME, log, tmp } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 1) / 1000;
const chat = (id: number, last: number) => ({ id, type: { _: "chatTypePrivate", user_id: id }, title: `chat ${id}`, notification_settings: { use_default_mute_for: false, mute_for: 0 }, chat_lists: [{ _: "chatListMain" }], last_message: { id: last, date: T0 + last } });
const msg = (id: number) => ({ id, chat_id: 7, date: T0 + id, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 9 }, content: { _: "messageText", text: { _: "formattedText", text: `synthetic ${id}`, entities: [] } } });

test("a message whose update failed is read back from history before the next one is handled", async () => {
  const td = new FakeTd().on("getMessageLocally", { id: 1, is_outgoing: true }).on("getScopeNotificationSettings", { mute_for: 0 });
  const store = openStore(tmp("t.sqlite"));
  const feed = updateFeed(store.db);
  const ingest = createIngest({ td, store, feed, now: () => (T0 + 60) * 1000, me: () => ME, excluded: new Set(), agentSends: new Set(), log });
  const ids = () => (feed.page(0, 100).updates as Update[]).map((u) => (u.kind === "message" ? u.message_id : u.kind)); // as: the page holds what ingest pushed

  // The first message of a chat not loaded yet: its chat lookup fails once; the history read that follows finds it.
  let fails = 1;
  td.on("getChat", () => {
    if (fails-- > 0) throw new TdError(500, "Timeout");
    return chat(7, 6);
  });
  // History already holds message 6, still to come as its own update: recovery stops at the failed message.
  td.on("getChatHistory", { messages: [msg(6), msg(5)] });
  await ingest.handle({ _: "updateNewMessage", message: msg(5) });
  await ingest.handle({ _: "updateNewMessage", message: msg(6) });
  expect(ids()).toEqual(["5", "6"]);
});
