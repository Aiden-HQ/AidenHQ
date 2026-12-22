// The Telegram writes, adapter side: `dispatch` runs one kernel-authorized call as the owner's account. It is the `dispatch` of
// `adapterGuard.send` (@aidenhq/core-sdk/adapter), so it only ever runs after the kernel's signature, the ledger's claim and the agent
// signature check. It answers `failed` only when Telegram provably did nothing (a TDLib refusal, or a check here before the call) and
// `unknown` when the outcome is open (no confirmation in 60 s, a dropped client, a TDLib error of its own such as a request aborted at
// shutdown): never retried blind.
import type { Outcome } from "@aidenhq/core-sdk/adapter";
import { renderTelegram } from "@aidenhq/core-sdk/official";
import type { AgentSends } from "./store.js";
import { TdError, type Me, type TdClient, type TdUpdate } from "./td.js";
import type * as Td from "./tdlib-types.js";

const POLL_MS = 100;
const POLL_TIMEOUT_MS = 60_000;
const NOT_CONNECTED = "Telegram isn't connected: pair it from its setup page";
const UNKNOWN = "Telegram didn't confirm the message in time. Check the chat in Telegram before asking again.";
const DROPPED = "The adapter lost its connection to Telegram while sending. Check the chat in Telegram before asking again.";

/** Each write tool's action. `telegram_forward` has none: an agent's forward is refused before dispatch (the manifest declares `refuse`). */
export const ACTIONS = {
  telegram_send: "send",
  telegram_reply: "reply",
  telegram_summon_reply: "summon_reply",
  telegram_summon_react: "ack",
  telegram_react: "react",
  telegram_edit_own: "edit",
  telegram_delete_own: "delete",
  telegram_delete_incoming: "delete_incoming",
  telegram_delete_chat: "delete_chat",
  telegram_block_user: "block",
  telegram_save_draft: "draft",
} as const;
export type Action = (typeof ACTIONS)[keyof typeof ACTIONS];
export type WriteArgs = { chat_id: string | number; text?: string; reply_to_message_id?: string | number; message_id?: string | number; emoji?: string };

/** The final message ids of sends, from TDLib's `updateMessageSendSucceeded` / `Failed` (keyed by the temporary id `sendMessage` returned). */
type Settled = { id: number } | { error: string; code: number };
type Confirmations = { handle(u: TdUpdate): void; wait(chatId: number, tempId: number, deadline: number): Promise<Settled | undefined> };
export function confirmations(sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Confirmations {
  const settled = new Map<string, Settled>();
  const keep = (key: string, v: Settled) => {
    settled.set(key, v);
    if (settled.size > 1000) settled.delete(settled.keys().next().value!);
  };
  return {
    handle(u) {
      const x = u as unknown as { old_message_id?: number; message?: { id: number; chat_id: number }; error?: { code?: number; message?: string } }; // as: only the fields read here, checked below
      if (typeof x.old_message_id !== "number" || !x.message) return;
      if (u._ === "updateMessageSendSucceeded") keep(`${x.message.chat_id}:${x.old_message_id}`, { id: x.message.id });
      if (u._ === "updateMessageSendFailed") keep(`${x.message.chat_id}:${x.old_message_id}`, { error: x.error?.message ?? "unknown error", code: x.error?.code ?? 500 });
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

/** Whether `m` is the owner's: TDLib's outgoing flag, or the sender id (Saved Messages reports the owner's messages as incoming). Unknown until the owner's id is loaded, when the flag alone says no. */
const isOwn = (m: Td.message, me: Me | undefined): boolean | undefined => (m.is_outgoing ? true : me ? m.sender_id._ === "messageSenderUser" && m.sender_id.user_id === me.user_id : undefined);
const content = (rendered: ReturnType<typeof renderTelegram>) => ({ _: "inputMessageText", text: { _: "formattedText", ...rendered } });
const failed = (error: string): Outcome => ({ outcome: "failed", error });
// TDLib's 4xx answers (bad request, forbidden, flood wait) are Telegram refusing before it did anything; a 5xx (a request aborted while
// TDLib shut down) may have been acted on.
const refused = (e: TdError, what: string): Outcome => (e.code >= 500 ? { outcome: "unknown", why: `${what}: ${e.message}. Check the chat in Telegram before asking again.` } : failed(`${what}: ${e.message}`));

/** The text of the draft a chat holds, when it is a text draft. */
const draftText = (m: Td.draftMessage): string | undefined => (m.content._ === "draftMessageContentText" ? m.content.text.text : undefined);

/** The last draft text an agent saved in each chat: only a draft still holding exactly that is the agent's to revise. */
export type Drafts = { get(chatId: number): string | undefined; set(chatId: number, text: string): void };

export function sender(d: { td: () => TdClient | undefined; me: () => Me | undefined; excluded: { has(chatId: number): boolean }; confirmations: Confirmations; drafts?: Drafts; /** Paces the account's actions (`sendPacer`): the 30 an hour and one per chat per 10 s a limited account needs. */ pacer?: { take(chat: string, account?: string): string | undefined }; /** The agent's own sends, persisted: ingest stores their final messages without waking anyone. */ sends?: AgentSends; /** A conversation was deleted for both sides: the source tombstones every message it stored for it. */ onChatDeleted?: (chatId: number, chat: Td.chat) => Promise<void> | void; timeoutMs?: number }) {
  const saved = new Map<number, string>();
  const drafts: Drafts = d.drafts ?? { get: (c) => saved.get(c), set: (c, t) => void saved.set(c, t) };
  return {
    /** Never throws for a definite refusal; anything unexpected escapes to the guard, which records `unknown`. */
    async dispatch(action: Action, a: WriteArgs, effectKey = ""): Promise<Outcome> {
      const td = d.td();
      if (!td) return failed(NOT_CONNECTED);
      const chatId = Number(a.chat_id);
      if (d.excluded.has(chatId)) return failed("this chat is excluded (telegram_exclude_chats)");
      const text = a.text !== undefined ? renderTelegram(a.text) : undefined;
      const messageId = Number(a.message_id);
      // The checks only read: whatever goes wrong in them (a TDLib error, a dropped client) means nothing was sent, so it is `failed`.
      let chat: Td.chat;
      let topic: unknown;
      let replyTo = action === "reply" || action === "summon_reply" ? a.reply_to_message_id : undefined;
      try {
        chat = await td.invoke<Td.chat>({ _: "getChat", chat_id: chatId });
        if (chat.type._ === "chatTypeSecret") return failed("secret chats aren't supported");
        // setChatDraftMessage replaces the draft: the owner's own unsent message is never overwritten, only a draft an agent saved and the owner left alone.
        if (action === "draft" && chat.draft_message && draftText(chat.draft_message) !== drafts.get(chatId)) return failed("the chat already holds an unsent draft of yours: it is not replaced");
        if (action === "edit" || action === "delete") {
          const m = await td.invoke<Td.message>({ _: "getMessage", chat_id: chatId, message_id: messageId });
          if (isOwn(m, d.me()) !== true) return failed("only your own messages can be edited or deleted");
        }
        if (action === "delete_incoming") {
          const m = await td.invoke<Td.message>({ _: "getMessage", chat_id: chatId, message_id: messageId });
          // Fails closed: until the owner's id is known an ambiguous message is not treated as someone else's.
          if (isOwn(m, d.me()) !== false) return failed("that is your own message (or the account isn't identified yet): use telegram_delete_own");
        }
        // TDLib sends a reply whose target is gone as a plain message: check the target first, so an agent's reply never becomes a
        // standalone statement. A summoned answer whose summoning message was deleted is still the answer to that chat: it goes as a plain message.
        if (action === "reply" || action === "summon_reply") {
          const target = await td.invoke<Td.message>({ _: "getMessage", chat_id: chatId, message_id: Number(a.reply_to_message_id) }).catch((e: unknown) => {
            if (action === "summon_reply" && e instanceof TdError && e.code === 404) return undefined;
            throw e;
          });
          if (!target) {
            // A forum's answer belongs in the summons' own topic, which only the message named: with it gone, nothing is posted in another topic.
            if (chat.type._ === "chatTypeSupergroup" && (await td.invoke<{ is_forum?: boolean }>({ _: "getSupergroup", supergroup_id: chat.type.supergroup_id })).is_forum !== false)
              return failed("the summoning message was deleted and this group's topic for it is unknown, so the answer is not posted in another topic");
            replyTo = undefined;
          }
          // In a forum the reply goes to the replied-to message's topic, never the default one.
          if (target?.topic_id?._ === "messageTopicForum") topic = { _: "messageTopicForum", forum_topic_id: target.topic_id.forum_topic_id };
        }
        // Blocking is per user: a group is refused here, before it takes a place in the pace.
        if (action === "block" && chat.type._ !== "chatTypePrivate") return failed("only a private chat can be blocked here: blocking is per person, not per group or channel");
        // A whole-conversation delete is for a private chat, and only when Telegram will delete it for both sides.
        if (action === "delete_chat" && chat.type._ !== "chatTypePrivate") return failed("only a private chat can be deleted here: groups and channels keep per-message deletes");
        if (action === "delete_chat" && !chat.can_be_deleted_for_all_users) return failed("this chat can't be deleted for both sides");
      } catch (e) {
        return failed(`Telegram refused: ${e instanceof Error ? e.message : String(e)}`);
      }
      // The one place an action is counted against the account's pace: after every check, right before Telegram is called, keyed by
      // the chat Telegram resolved (not the spelling given) and the account. A draft counts too: Telegram syncs it to the account's other devices.
      // The kernel's 👀 does not: it must land within a second, and the summoned answer that follows must not wait on it.
      const slow = action === "ack" ? undefined : d.pacer?.take(String(chat.id), d.me() ? `telegram:${d.me()!.user_id}` : "");
      if (slow) return failed(slow);
      let intent: number | undefined;
      try {
        switch (action) {
          case "react":
          case "ack":
            await td.invoke({ _: "addMessageReaction", chat_id: chatId, message_id: messageId, reaction_type: { _: "reactionTypeEmoji", emoji: a.emoji }, is_big: false, update_recent_reactions: true });
            return { outcome: "delivered", result: { message_id: messageId } };
          case "edit":
            await td.invoke({ _: "editMessageText", chat_id: chatId, message_id: messageId, input_message_content: content(text!) });
            return { outcome: "delivered", result: { message_id: messageId } };
          case "delete":
          case "delete_incoming":
            await td.invoke({ _: "deleteMessages", chat_id: chatId, message_ids: [messageId], revoke: true });
            return { outcome: "delivered", result: { message_id: messageId } };
          case "delete_chat":
            await td.invoke({ _: "deleteChatHistory", chat_id: chatId, remove_from_chat_list: true, revoke: true });
            await d.onChatDeleted?.(chatId, chat);
            return { outcome: "delivered", result: {} };
          case "block": {
            // Blocking is per user, so only a private chat names one. The pinned TDLib has no blockUser: its method is setMessageSenderBlockList.
            if (chat.type._ !== "chatTypePrivate") return failed("only a private chat can be blocked here: blocking is per person, not per group or channel");
            await td.invoke({ _: "setMessageSenderBlockList", sender_id: { _: "messageSenderUser", user_id: chat.type.user_id }, block_list: { _: "blockListMain" } });
            return { outcome: "delivered", result: {} };
          }
          case "draft":
            await td.invoke({
              _: "setChatDraftMessage",
              chat_id: chatId,
              draft_message: {
                _: "draftMessage",
                ...(a.reply_to_message_id !== undefined ? { reply_to: { _: "inputMessageReplyToMessage", message_id: Number(a.reply_to_message_id) } } : {}),
                content: { _: "draftMessageContentText", text: { _: "formattedText", ...text! } },
              },
            });
            drafts.set(chatId, text!.text);
            return { outcome: "delivered", result: {} };
        }
        // The intent is durable before Telegram is called, so an echo after a crash is never taken for the owner's words.
        intent = d.sends?.begin(chatId, effectKey, text!.text);
        const temp = await td.invoke<Td.message>({
          _: "sendMessage",
          chat_id: chatId,
          ...(replyTo !== undefined ? { reply_to: { _: "inputMessageReplyToMessage", message_id: Number(replyTo) } } : {}),
          ...(topic ? { topic_id: topic } : {}),
          input_message_content: content(text!),
        });
        if (typeof temp?.id !== "number") return { outcome: "unknown", why: "Telegram returned no message for the send" };
        if (intent !== undefined) d.sends?.sent(intent, temp.id);
        const done = await d.confirmations.wait(chatId, temp.id, Date.now() + (d.timeoutMs ?? POLL_TIMEOUT_MS));
        if (!done) return { outcome: "unknown", why: UNKNOWN };
        if (!("error" in done)) return { outcome: "delivered", result: { message_id: done.id } };
        if (done.code >= 500) return { outcome: "unknown", why: `Telegram reported ${done.error}. Check the chat in Telegram before asking again.` };
        if (intent !== undefined) d.sends?.failed(intent);
        return failed(`Telegram refused the message: ${done.error}`);
      } catch (e) {
        // A TDLib error is Telegram's definite answer (nothing was sent when it is a 4xx); anything else (a dropped client) leaves the outcome open.
        if (e instanceof TdError && e.code < 500 && intent !== undefined) d.sends?.failed(intent);
        return e instanceof TdError ? refused(e, "Telegram refused") : { outcome: "unknown", why: DROPPED };
      }
    },
  };
}
