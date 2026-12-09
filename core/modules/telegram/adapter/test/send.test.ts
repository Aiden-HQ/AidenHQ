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
