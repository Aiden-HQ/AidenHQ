import { expect, test } from "bun:test";
import { sendPacer } from "@aidenhq/core-sdk/adapter";
import { confirmations, sender } from "../src/send.js";
import { READ_STATE_METHODS, TdError } from "../src/td.js";
import { FakeTd } from "./fake-td.js";
import { ME, tmp } from "./helpers.js";

// A sender over a scripted TDLib. `sendMessage` returns a temporary message; the final id arrives as TDLib's own update does.
function setup(o: { settle?: "succeeded" | "failed" | "never"; excluded?: number[] } = {}) {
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
  const send = sender({ td: () => fake, me: () => ME, excluded: new Set(o.excluded ?? []), confirmations: done, timeoutMs: 50 });
  return { fake, send };
}
const args = { chat_id: "-1", text: "hi" };

test("a send is delivered with the final message id once Telegram confirms it", async () => {
  const { fake, send } = setup();
  expect(await send.dispatch("send", args)).toEqual({ outcome: "delivered", result: { message_id: 1000 } });
  expect(fake.calls.find((c) => c._ === "sendMessage")).toMatchObject({ chat_id: -1, input_message_content: { _: "inputMessageText", text: { text: "hi" } } });
});

test("an account's actions keep their pace: 30 an hour and one per chat per 10 s, and only an action that goes out counts", async () => {
  let t = 1_800_000_000_000;
  const pacer = sendPacer(tmp("pacing.sqlite"), { capPerHour: 30, gapMs: 10_000, now: () => t });
  const { fake } = setup();
  fake.on("addMessageReaction", {}).on("setChatDraftMessage", {}).on("getChat", (r: { chat_id: number }) => ({ id: r.chat_id, type: { _: "chatTypeSupergroup", is_channel: false } }));
  const done = confirmations(async () => undefined);
  const s = sender({ td: () => fake, me: () => ME, excluded: new Set(), confirmations: done, pacer, timeoutMs: 50 });
  expect((await s.dispatch("react", { chat_id: "-1", message_id: "2", emoji: "👍" })).outcome).toBe("delivered");
  const slow = await s.dispatch("react", { chat_id: "-1", message_id: "3", emoji: "👍" });
  expect(slow).toMatchObject({ outcome: "failed", error: expect.stringContaining("one action per chat every 10 s") });
  expect(fake.calls.filter((c) => c._ === "addMessageReaction")).toHaveLength(1); // the refused one never reached Telegram
  // The same chat under another spelling is the same chat; a draft counts too (Telegram syncs it to the account's other devices).
  expect((await s.dispatch("react", { chat_id: "-01", message_id: "2", emoji: "👍" })).outcome).toBe("failed");
  expect((await s.dispatch("draft", { chat_id: "-5", text: "hi" })).outcome).toBe("delivered");
  t += 11_000;
  for (let i = 0; i < 28; i++) {
    t += 11_000;
    expect((await s.dispatch("react", { chat_id: `-${10 + i}`, message_id: "2", emoji: "👍" })).outcome, `action ${i}`).toBe("delivered");
  }
  t += 11_000;
  expect(await s.dispatch("react", { chat_id: "-99", message_id: "2", emoji: "👍" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("30 an hour") });
  // Another account linked on the same host starts its own hour.
  const other = sender({ td: () => fake, me: () => ({ ...ME, user_id: 43 }), excluded: new Set(), confirmations: done, pacer, timeoutMs: 50 });
  expect((await other.dispatch("react", { chat_id: "-99", message_id: "2", emoji: "👍" })).outcome).toBe("delivered");
});

test("a reply carries its target, and a vanished target is a refusal, never a standalone message", async () => {
  const { fake, send } = setup();
  fake.on("getMessage", { id: 7, chat_id: -1 });
  await send.dispatch("reply", { chat_id: "-1", reply_to_message_id: "7", text: "re" });
  expect(fake.calls.find((c) => c._ === "sendMessage")).toMatchObject({ reply_to: { _: "inputMessageReplyToMessage", message_id: 7 } });
  fake.on("getMessage", () => {
    throw new TdError(404, "Message not found");
  });
  fake.calls.length = 0;
  expect((await send.dispatch("reply", { chat_id: "-1", reply_to_message_id: "8", text: "re" })).outcome).toBe("failed");
  expect(fake.calls.some((c) => c._ === "sendMessage")).toBe(false);
});

test("Telegram refusing the send is failed; no confirmation in time is unknown", async () => {
  expect(await setup({ settle: "failed" }).send.dispatch("send", args)).toEqual({ outcome: "failed", error: "Telegram refused the message: CHAT_WRITE_FORBIDDEN" });
  const never = await setup({ settle: "never" }).send.dispatch("send", args);
  expect(never.outcome).toBe("unknown");
});

test("a TDLib 5xx (a request aborted at shutdown) may have been acted on: unknown, not failed; but an aborted check sent nothing", async () => {
  const { fake, send } = setup();
  fake.on("getMessage", () => {
    throw new TdError(500, "Request aborted");
  });
  expect((await send.dispatch("reply", { chat_id: "-1", reply_to_message_id: "7", text: "re" })).outcome).toBe("failed");
  expect(fake.calls.some((c) => c._ === "sendMessage")).toBe(false);
  fake.on("deleteMessages", () => {
    throw new TdError(500, "Request aborted");
  });
  fake.on("getMessage", { id: 2, is_outgoing: true });
  expect((await send.dispatch("delete", { chat_id: "-1", message_id: "2" })).outcome).toBe("unknown");
  const done = confirmations(async () => undefined);
  const s2 = sender({ td: () => fake, me: () => ME, excluded: new Set(), confirmations: done, timeoutMs: 50 });
  fake.on("sendMessage", (r: { chat_id: number }) => {
    queueMicrotask(() => done.handle({ _: "updateMessageSendFailed", old_message_id: 900, message: { id: 900, chat_id: r.chat_id }, error: { code: 500, message: "Request aborted" } }));
    return { id: 900, chat_id: r.chat_id };
  });
  expect((await s2.dispatch("send", args)).outcome).toBe("unknown");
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

test("delete_incoming fails closed until the owner is identified, and delete_own accepts Saved Messages", async () => {
  const { fake, send } = setup();
  fake.on("deleteMessages", {});
  // Saved Messages: reported incoming, but the sender is the owner.
  fake.on("getMessage", { id: 2, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: ME.user_id } });
  const noMe = sender({ td: () => fake, me: () => undefined, excluded: new Set(), confirmations: confirmations(), timeoutMs: 50 });
  expect((await noMe.dispatch("delete_incoming", { chat_id: "-1", message_id: "2" })).outcome).toBe("failed"); // owner unknown: ambiguous, so refused
  fake.on("getMessage", { id: 3, is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id } });
  expect((await noMe.dispatch("delete_incoming", { chat_id: "-1", message_id: "3" })).outcome).toBe("failed"); // outgoing is never someone else's
  fake.on("getMessage", { id: 2, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: ME.user_id } });
  expect((await send.dispatch("delete", { chat_id: "-1", message_id: "2" })).outcome).toBe("delivered");
  expect(fake.calls.filter((c) => c._ === "deleteMessages")).toHaveLength(1);
});

test("a draft never replaces one the owner already has in the chat", async () => {
  const { fake, send } = setup();
  fake.on("setChatDraftMessage", {});
  fake.on("getChat", { id: -1, type: { _: "chatTypeSupergroup", is_channel: false }, draft_message: { _: "draftMessage" } });
  expect((await send.dispatch("draft", { chat_id: "-1", text: "hi" })).outcome).toBe("failed");
  expect(fake.calls.some((c) => c._ === "setChatDraftMessage")).toBe(false);
});

test("an agent may revise the draft it saved, until the owner changes it", async () => {
  const { fake, send } = setup();
  fake.on("setChatDraftMessage", {});
  const held = (text: string) => fake.on("getChat", { id: -1, type: { _: "chatTypeSupergroup", is_channel: false }, draft_message: { _: "draftMessage", content: { _: "draftMessageContentText", text: { _: "formattedText", text, entities: [] } } } });
  expect((await send.dispatch("draft", { chat_id: "-1", text: "first" })).outcome).toBe("delivered");
  held("first"); // the chat now holds what the agent saved
  expect((await send.dispatch("draft", { chat_id: "-1", text: "second" })).outcome).toBe("delivered");
  held("the owner typed over it");
  expect((await send.dispatch("draft", { chat_id: "-1", text: "third" })).outcome).toBe("failed");
  expect(fake.calls.filter((c) => c._ === "setChatDraftMessage")).toHaveLength(2);
});

test("block takes only a private chat and calls setMessageSenderBlockList", async () => {
  const { fake, send } = setup();
  fake.on("setMessageSenderBlockList", {});
  expect(await send.dispatch("block", { chat_id: "-1" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("only a private chat") });
  fake.on("getChat", { id: 5, title: "Ravi", type: { _: "chatTypePrivate", user_id: 5 } });
  expect((await send.dispatch("block", { chat_id: "5" })).outcome).toBe("delivered");
  expect(fake.calls.find((c) => c._ === "setMessageSenderBlockList")).toMatchObject({ sender_id: { _: "messageSenderUser", user_id: 5 }, block_list: { _: "blockListMain" } });
});

test("react and draft call the TDLib methods the pinned types accept", async () => {
  const { fake, send } = setup();
  fake.on("addMessageReaction", {}).on("setChatDraftMessage", {});
  expect((await send.dispatch("react", { chat_id: "-1", message_id: "2", emoji: "👍" })).outcome).toBe("delivered");
  expect((await send.dispatch("draft", { chat_id: "-1", text: "hi" })).outcome).toBe("delivered");
  expect(fake.calls.find((c) => c._ === "setChatDraftMessage")).toMatchObject({ draft_message: { _: "draftMessage", content: { _: "draftMessageContentText", text: { text: "hi" } } } });
  expect(fake.calls.filter((c) => READ_STATE_METHODS.has(c._))).toEqual([]);
});

test("a confirmation that lands before the wait starts is still found", async () => {
  const done = confirmations(async () => undefined);
  done.handle({ _: "updateMessageSendSucceeded", old_message_id: 5, message: { id: 6, chat_id: 1 } });
  expect(await done.wait(1, 5, Date.now() + 1000)).toEqual({ id: 6 });
  expect(await done.wait(1, 99, Date.now() - 1)).toBeUndefined();
});
