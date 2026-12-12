import { expect, test } from "bun:test";
import { sendPacer } from "@aidenhq/core-sdk/adapter";
import { confirmations, sender } from "../src/send.js";
import { READ_STATE_METHODS, TdError } from "../src/td.js";
import type * as Td from "../src/tdlib-types.js";
import { FakeTd } from "./fake-td.js";
import { ME, tmp } from "./helpers.js";

// A sender over a scripted TDLib. `sendMessage` returns a temporary message; the final id arrives as TDLib's own update does.
function setup(o: { settle?: "succeeded" | "failed" | "never"; excluded?: number[]; onChatDeleted?: (chatId: number, chat: Td.chat) => void } = {}) {
  const done = confirmations(async () => undefined);
  const fake: FakeTd = new FakeTd()
    .on("getChat", { id: -1, title: "T", type: { _: "chatTypeSupergroup", is_channel: false } })
    .on("sendMessage", (r: { chat_id: number }) => {
      const temp = { id: 900, chat_id: r.chat_id };
      if (o.settle !== "never")
        queueMicrotask(() =>
          done.handle(
            o.settle === "failed"
              ? { _: "updateMessageSendFailed", old_message_id: 900, message: { id: 900, chat_id: r.chat_id }, error: { code: 400, message: "CHAT_WRITE_FORBIDDEN" } }
              : { _: "updateMessageSendSucceeded", old_message_id: 900, message: { id: 1000, chat_id: r.chat_id } },
          ),
        );
      return temp;
    });
  const send = sender({ td: () => fake, me: () => ME, excluded: new Set(o.excluded ?? []), confirmations: done, onChatDeleted: o.onChatDeleted, timeoutMs: 50 });
  return { fake, send };
}
const args = { chat_id: "-1", text: "hi" };

test("Telegram refusing the send is failed; no confirmation in time is unknown", async () => {
  expect(await setup({ settle: "failed" }).send.dispatch("send", args)).toEqual({ outcome: "failed", error: "Telegram refused the message: CHAT_WRITE_FORBIDDEN" });
  const never = await setup({ settle: "never" }).send.dispatch("send", args);
  expect(never.outcome).toBe("unknown");
});

test("a TDLib error is failed, but a dropped client leaves the outcome unknown", async () => {
  const { fake, send } = setup();
  fake.on("sendMessage", () => {
    throw new TdError(400, "USER_IS_BLOCKED");
  });
  expect(await send.dispatch("send", args)).toEqual({ outcome: "failed", error: "Telegram refused: USER_IS_BLOCKED" });
  fake.on("sendMessage", () => {
    throw new Error("socket closed");
  });
  expect((await send.dispatch("send", args)).outcome).toBe("unknown");
});

test("not connected, an excluded chat and a secret chat fail before anything is sent", async () => {
  const { fake, send } = setup({ excluded: [-9] });
  expect((await send.dispatch("send", { chat_id: "-9", text: "x" })).outcome).toBe("failed");
  fake.on("getChat", { id: -1, type: { _: "chatTypeSecret" } });
  expect(await send.dispatch("send", args)).toMatchObject({ outcome: "failed", error: "secret chats aren't supported" });
  const none = sender({ td: () => undefined, me: () => ME, excluded: new Set(), confirmations: confirmations() });
  expect(await none.dispatch("send", args)).toMatchObject({ outcome: "failed" });
  expect(fake.calls.filter((c) => c._ === "sendMessage")).toEqual([]);
});

test("edit and delete act only on the owner's own messages; delete_incoming never on them", async () => {
  const { fake, send } = setup();
  fake
    .on("getMessage", (r: { message_id: number }) => ({ id: r.message_id, is_outgoing: r.message_id === 2, sender_id: { _: "messageSenderUser", user_id: r.message_id === 2 ? ME.user_id : 7 } }))
    .on("editMessageText", {})
    .on("deleteMessages", {});
  expect((await send.dispatch("edit", { chat_id: "-1", message_id: "3", text: "x" })).outcome).toBe("failed");
  expect((await send.dispatch("delete", { chat_id: "-1", message_id: "3" })).outcome).toBe("failed");
  expect(await send.dispatch("delete_incoming", { chat_id: "-1", message_id: "2" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("your own message") });
  expect(fake.calls.filter((c) => c._ === "editMessageText" || c._ === "deleteMessages")).toEqual([]);
  expect((await send.dispatch("edit", { chat_id: "-1", message_id: "2", text: "x" })).outcome).toBe("delivered");
  expect((await send.dispatch("delete", { chat_id: "-1", message_id: "2" })).outcome).toBe("delivered");
  expect((await send.dispatch("delete_incoming", { chat_id: "-1", message_id: "3" })).outcome).toBe("delivered");
  expect(fake.calls.filter((c) => c._ === "deleteMessages")).toMatchObject([{ message_ids: [2], revoke: true }, { message_ids: [3], revoke: true }]);
});

test("delete_incoming fails closed until the owner is identified", async () => {
  const { fake, send } = setup();
  fake.on("deleteMessages", {});
  const noMe = sender({ td: () => fake, me: () => undefined, excluded: new Set(), confirmations: confirmations(), timeoutMs: 50 });
  // Saved Messages report a message as incoming though the owner sent it: with the owner unknown that is ambiguous, so refused.
  fake.on("getMessage", { id: 2, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: ME.user_id } });
  expect((await noMe.dispatch("delete_incoming", { chat_id: "-1", message_id: "2" })).outcome).toBe("failed");
  fake.on("getMessage", { id: 3, is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id } });
  expect((await noMe.dispatch("delete_incoming", { chat_id: "-1", message_id: "3" })).outcome).toBe("failed");
  expect(fake.calls.some((c) => c._ === "deleteMessages")).toBe(false);
});

test("delete_chat removes a private conversation only, and an excluded chat is refused before Telegram", async () => {
  const purged: { id: number; type: string }[] = [];
  const { fake, send } = setup({ onChatDeleted: (id, chat) => purged.push({ id, type: chat.type._ }) });
  fake.on("getChat", { id: 7, type: { _: "chatTypePrivate", user_id: 5 }, can_be_deleted_for_all_users: true }).on("deleteChatHistory", {});
  expect(await send.dispatch("delete_chat", { chat_id: "7" })).toEqual({ outcome: "delivered", result: {} });
  expect(fake.calls.filter((c) => c._ === "deleteChatHistory")).toMatchObject([{ chat_id: 7, remove_from_chat_list: true, revoke: true }]);
  // The source is told to tombstone the chat only after Telegram confirmed the delete.
  expect(purged).toEqual([{ id: 7, type: "chatTypePrivate" }]);
  fake.on("getChat", { id: -1, type: { _: "chatTypeSupergroup", is_channel: false } });
  expect(await send.dispatch("delete_chat", { chat_id: "-1" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("only a private chat") });
  fake.on("getChat", { id: 8, type: { _: "chatTypePrivate", user_id: 6 }, can_be_deleted_for_all_users: false });
  expect(await send.dispatch("delete_chat", { chat_id: "8" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("both sides") });
  expect(fake.calls.filter((c) => c._ === "deleteChatHistory")).toHaveLength(1);
  expect(purged).toEqual([{ id: 7, type: "chatTypePrivate" }]);
  const excluded = sender({ td: () => fake, me: () => ME, excluded: new Set([7]), confirmations: confirmations(), timeoutMs: 50 });
  expect(await excluded.dispatch("delete_chat", { chat_id: "7" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("excluded") });
  expect(fake.calls.filter((c) => c._ === "deleteChatHistory")).toHaveLength(1);
});

test("an account's actions keep their pace: one per chat per 10 s, a draft counts too, and a refused action never reaches Telegram", async () => {
  let t = 1_800_000_000_000;
  const pacer = sendPacer(tmp("pacing.sqlite"), { capPerHour: 30, gapMs: 10_000, now: () => t });
  const { fake } = setup();
  fake.on("addMessageReaction", {}).on("setChatDraftMessage", {}).on("getChat", (r: { chat_id: number }) => ({ id: r.chat_id, type: { _: "chatTypeSupergroup", is_channel: false } }));
  const s = sender({ td: () => fake, me: () => ME, excluded: new Set(), confirmations: confirmations(async () => undefined), pacer, timeoutMs: 50 });
  const react = (chat: string) => s.dispatch("react", { chat_id: chat, message_id: "2", emoji: "👍" });
  expect((await react("-1")).outcome).toBe("delivered");
  expect(await react("-1")).toMatchObject({ outcome: "failed", error: expect.stringContaining("one action per chat every 10 s") });
  expect(fake.calls.filter((c) => c._ === "addMessageReaction")).toHaveLength(1);
  expect((await react("-01")).outcome).toBe("failed"); // another spelling of the same chat
  expect((await s.dispatch("draft", { chat_id: "-5", text: "hi" })).outcome).toBe("delivered"); // Telegram syncs a draft to the account's other devices, so it takes the chat's slot
  expect((await react("-5")).outcome).toBe("failed");
  t += 11_000;
  expect((await react("-1")).outcome).toBe("delivered");
});

test("an agent may revise the draft it saved, until the owner changes it; it never replaces one the owner already had", async () => {
  const { fake, send } = setup();
  fake.on("setChatDraftMessage", {});
  const held = (text: string) => fake.on("getChat", { id: -1, type: { _: "chatTypeSupergroup", is_channel: false }, draft_message: { _: "draftMessage", content: { _: "draftMessageContentText", text: { _: "formattedText", text, entities: [] } } } });
  held("the owner's own draft");
  expect((await send.dispatch("draft", { chat_id: "-1", text: "hi" })).outcome).toBe("failed");
  expect(fake.calls.some((c) => c._ === "setChatDraftMessage")).toBe(false);
  fake.on("getChat", { id: -1, type: { _: "chatTypeSupergroup", is_channel: false } });
  expect((await send.dispatch("draft", { chat_id: "-1", text: "first" })).outcome).toBe("delivered");
  held("first"); // the chat now holds what the agent saved
  expect((await send.dispatch("draft", { chat_id: "-1", text: "second" })).outcome).toBe("delivered");
  held("the owner typed over it");
  expect((await send.dispatch("draft", { chat_id: "-1", text: "third" })).outcome).toBe("failed");
  expect(fake.calls.filter((c) => c._ === "setChatDraftMessage")).toHaveLength(2);
});

test("the kernel's 👀 takes no place in the chat's pace, so the summoned answer after it is not held back", async () => {
  const pacer = sendPacer(tmp("pacing-ack.sqlite"), { capPerHour: 30, gapMs: 10_000, now: () => 1_800_000_000_000 });
  const { fake } = setup();
  fake.on("addMessageReaction", {}).on("getMessage", { id: 2, chat_id: -1 });
  const s = sender({ td: () => fake, me: () => ME, excluded: new Set(), confirmations: confirmations(async () => undefined), pacer, timeoutMs: 50 });
  expect((await s.dispatch("ack", { chat_id: "-1", message_id: "2", emoji: "👀" })).outcome).toBe("delivered");
  expect(fake.calls.find((c) => c._ === "addMessageReaction")).toMatchObject({ chat_id: -1, message_id: 2, reaction_type: { emoji: "👀" } });
  expect((await s.dispatch("summon_reply", { chat_id: "-1", reply_to_message_id: "2", text: "hi" })).outcome).not.toBe("failed");
});

test("a summoned answer whose summoning message is gone goes to the chat without a reply-to; an agent's own reply to it fails", async () => {
  const { fake, send } = setup();
  fake.on("getChat", { id: -1, type: { _: "chatTypeBasicGroup" } }).on("getMessage", () => {
    throw new TdError(404, "Not Found");
  });
  expect(await send.dispatch("reply", { chat_id: "-1", reply_to_message_id: "5", text: "hi" })).toEqual({ outcome: "failed", error: "Telegram refused: Not Found" });
  expect(fake.calls.filter((c) => c._ === "sendMessage")).toEqual([]);
  expect(await send.dispatch("summon_reply", { chat_id: "-1", reply_to_message_id: "5", text: "hi" })).toEqual({ outcome: "delivered", result: { message_id: 1000 } });
  const sent = fake.calls.find((c) => c._ === "sendMessage");
  expect(sent).toBeDefined();
  expect(sent && "reply_to" in sent).toBe(false);
});

test("in a forum, a summoned answer whose message is gone is not posted in another topic", async () => {
  const { fake, send } = setup();
  fake.on("getChat", { id: -1, type: { _: "chatTypeSupergroup", supergroup_id: 7, is_channel: false } }).on("getSupergroup", { id: 7, is_forum: true }).on("getMessage", () => {
    throw new TdError(404, "Not Found");
  });
  expect(await send.dispatch("summon_reply", { chat_id: "-1", reply_to_message_id: "5", text: "hi" })).toMatchObject({ outcome: "failed" });
  expect(fake.calls.filter((c) => c._ === "sendMessage")).toEqual([]);
});
