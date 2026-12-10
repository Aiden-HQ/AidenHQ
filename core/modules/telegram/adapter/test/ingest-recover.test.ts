// An update that failed (a transient TDLib error) leaves a gap marker in the feed: the source tells core, which owes the range and reads it back.
import { updateFeed } from "@aidenhq/core-sdk/adapter";
import { expect, test } from "bun:test";
import { createIngest } from "../src/ingest.js";
import { openStore } from "../src/store.js";
import { TdError } from "../src/td.js";
import type { Update } from "../src/updates.js";
import { FakeTd } from "./fake-td.js";
import { ME, log, tmp } from "./helpers.js";

const T0 = Date.UTC(2026, 11, 1) / 1000;
const msg = (id: number) => ({ id, chat_id: 7, date: T0 + id, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 9 }, content: { _: "messageText", text: { _: "formattedText", text: `synthetic ${id}`, entities: [] } } });

test("a message whose update failed leaves a gap marker, and the next update is still handled", async () => {
  const td = new FakeTd().on("getScopeNotificationSettings", { mute_for: 0 });
  const store = openStore(tmp("t.sqlite"));
  const feed = updateFeed(store.db);
  const ingest = createIngest({ td, store, feed, now: () => (T0 + 60) * 1000, me: () => ME, excluded: new Set(), log });
  const kinds = () => (feed.page(0, 100).updates as Update[]).map((u) => (u.kind === "message" ? u.message_id : u.kind)); // as: the page holds what ingest pushed
  let fails = 1;
  td.on("getChat", (r: { chat_id: number }) => {
    if (fails-- > 0) throw new TdError(500, "Timeout");
    return { id: r.chat_id, type: { _: "chatTypePrivate", user_id: r.chat_id }, title: "c", notification_settings: { use_default_mute_for: false, mute_for: 0 }, chat_lists: [{ _: "chatListMain" }] };
  });
  await ingest.handle({ _: "updateNewMessage", message: msg(5) });
  await ingest.handle({ _: "updateNewMessage", message: msg(6) });
  expect(kinds()).toEqual(["gap", "6"]);
});
