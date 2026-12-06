// The Telegram writes, adapter side: `dispatch` runs one kernel-authorized call as the owner's account. It is the `dispatch` of
// `adapterGuard.send` (@aidenhq/core-sdk/adapter), so it only ever runs after the kernel's signature, the ledger's claim and the agent
// signature check. It answers `failed` only when Telegram provably did nothing (a TDLib refusal, or a check here before the call) and
// `unknown` when the outcome is open (no confirmation in 60 s, a dropped client): never retried blind.
import type { Outcome } from "@aidenhq/core-sdk/adapter";
import { renderTelegram } from "./format.js";
import { TdError, type Me, type TdClient, type TdUpdate } from "./td.js";

const POLL_MS = 100;
const POLL_TIMEOUT_MS = 60_000;
const NOT_CONNECTED = "Telegram isn't connected: pair it from its setup page";
const UNKNOWN = "Telegram didn't confirm the message in time. Check the chat in Telegram before asking again.";
const DROPPED = "The adapter lost its connection to Telegram while sending. Check the chat in Telegram before asking again.";

/** Each write tool's action. `telegram_forward` has none: an agent's forward is refused before dispatch (the manifest declares `refuse`). */
export const ACTIONS = {
  telegram_send: "send",
  telegram_reply: "reply",
  telegram_react: "react",
  telegram_edit_own: "edit",
  telegram_delete_own: "delete",
  telegram_delete_incoming: "delete_incoming",
  telegram_block_user: "block",
  telegram_save_draft: "draft",
} as const;
export type Action = (typeof ACTIONS)[keyof typeof ACTIONS];
export type WriteArgs = { chat_id: string; text?: string; reply_to_message_id?: string; message_id?: string; emoji?: string };

/** The final message ids of sends, from TDLib's `updateMessageSendSucceeded` / `Failed` (keyed by the temporary id `sendMessage` returned). */
export type Confirmations = { handle(u: TdUpdate): void; wait(chatId: number, tempId: number, deadline: number): Promise<{ id: number } | { error: string } | undefined> };
export function confirmations(sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Confirmations {
  const settled = new Map<string, { id: number } | { error: string }>();
  const keep = (key: string, v: { id: number } | { error: string }) => {
    settled.set(key, v);
    if (settled.size > 1000) settled.delete(settled.keys().next().value!);
  };
  return {
    handle(u) {
      const x = u as unknown as { old_message_id?: number; message?: { id: number; chat_id: number }; error?: { message?: string } };
      if (typeof x.old_message_id !== "number" || !x.message) return;
      if (u._ === "updateMessageSendSucceeded") keep(`${x.message.chat_id}:${x.old_message_id}`, { id: x.message.id });
      if (u._ === "updateMessageSendFailed") keep(`${x.message.chat_id}:${x.old_message_id}`, { error: x.error?.message ?? "unknown error" });
    },
    async wait(chatId, tempId, deadline) {
      for (;;) {
        const s = settled.get(`${chatId}:${tempId}`);
        if (s) return s;
        if (Date.now() >= deadline) return undefined;
        await sleep(POLL_MS);
      }
    },
  };
}

// Saved Messages reports the owner's own messages as incoming; the sender id names them.
const fromOwner = (m: any, me: Me | undefined): boolean => !!me && (m.is_outgoing === true || (m.sender_id?._ === "messageSenderUser" && m.sender_id.user_id === me.user_id));
const content = (rendered: ReturnType<typeof renderTelegram>) => ({ _: "inputMessageText", text: { _: "formattedText", ...rendered } });
const failed = (error: string): Outcome => ({ outcome: "failed", error });

export function sender(d: { td: () => TdClient | undefined; me: () => Me | undefined; excluded: { has(chatId: number): boolean }; confirmations: Confirmations; timeoutMs?: number }) {
  return {
    /** Never throws for a definite refusal; anything unexpected escapes to the guard, which records `unknown`. */
    async dispatch(action: Action, a: WriteArgs): Promise<Outcome> {
      const td = d.td();
      if (!td) return failed(NOT_CONNECTED);
      const chatId = Number(a.chat_id);
      if (d.excluded.has(chatId)) return failed("this chat is excluded (telegram_exclude_chats)");
      const text = a.text !== undefined ? renderTelegram(a.text) : undefined;
      const messageId = Number(a.message_id);
      try {
        const chat = await td.invoke<any>({ _: "getChat", chat_id: chatId });
        if (chat.type?._ === "chatTypeSecret") return failed("secret chats aren't supported");
        if (action === "edit" || action === "delete") {
          const m = await td.invoke<any>({ _: "getMessage", chat_id: chatId, message_id: messageId });
          if (!m.is_outgoing) return failed("only your own messages can be edited or deleted");
        }
        if (action === "delete_incoming") {
          const m = await td.invoke<any>({ _: "getMessage", chat_id: chatId, message_id: messageId });
          // `is_outgoing` alone misses Saved Messages: the sender id names the owner.
          if (fromOwner(m, d.me())) return failed("that is your own message: use telegram_delete_own");
        }
        switch (action) {
          case "react":
            await td.invoke({ _: "addMessageReaction", chat_id: chatId, message_id: messageId, reaction_type: { _: "reactionTypeEmoji", emoji: a.emoji }, is_big: false, update_recent_reactions: true });
            return { outcome: "delivered", result: { message_id: messageId } };
          case "edit":
            await td.invoke({ _: "editMessageText", chat_id: chatId, message_id: messageId, input_message_content: content(text!) });
            return { outcome: "delivered", result: { message_id: messageId } };
          case "delete":
          case "delete_incoming":
            await td.invoke({ _: "deleteMessages", chat_id: chatId, message_ids: [messageId], revoke: true });
            return { outcome: "delivered", result: { message_id: messageId } };
          case "block": {
            // Blocking is per user, so only a private chat names one. The pinned TDLib has no blockUser: its method is setMessageSenderBlockList.
            if (chat.type?._ !== "chatTypePrivate") return failed("only a private chat can be blocked here: blocking is per person, not per group or channel");
            await td.invoke({ _: "setMessageSenderBlockList", sender_id: { _: "messageSenderUser", user_id: chat.type.user_id }, block_list: { _: "blockListMain" } });
            return { outcome: "delivered", result: {} };
          }
          case "draft":
            await td.invoke({
              _: "setChatDraftMessage",
              chat_id: chatId,
              draft_message: {
                _: "draftMessage",
                ...(a.reply_to_message_id ? { reply_to: { _: "inputMessageReplyToMessage", message_id: Number(a.reply_to_message_id) } } : {}),
                content: { _: "draftMessageContentText", text: { _: "formattedText", ...text! } },
              },
            });
            return { outcome: "delivered", result: {} };
        }
        const temp = await td.invoke<any>({
          _: "sendMessage",
          chat_id: chatId,
          ...(action === "reply" ? { reply_to: { _: "inputMessageReplyToMessage", message_id: Number(a.reply_to_message_id) } } : {}),
          input_message_content: content(text!),
        });
        if (typeof temp?.id !== "number") return { outcome: "unknown", why: "Telegram returned no message for the send" };
        const done = await d.confirmations.wait(chatId, temp.id, Date.now() + (d.timeoutMs ?? POLL_TIMEOUT_MS));
        if (!done) return { outcome: "unknown", why: UNKNOWN };
        return "error" in done ? failed(`Telegram refused the message: ${done.error}`) : { outcome: "delivered", result: { message_id: done.id } };
      } catch (e) {
        // A TDLib error is Telegram's definite answer; anything else (a dropped client) leaves the outcome open.
        return e instanceof TdError ? failed(`Telegram refused: ${e.message}`) : { outcome: "unknown", why: DROPPED };
      }
    },
  };
}
