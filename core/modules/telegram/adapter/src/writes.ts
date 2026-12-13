// The write tools and what each declares (`sends`, as the manifest does): the one table the server registers through `adapterGuard`, so
// no write handler can be reached without the kernel's signature, the ledger's claim and (for `signs`) the agent signature.
// Input schemas are strict and carry no defaults or transforms: the kernel's digest is over the arguments exactly as received.
import type { SendDecl } from "@aidenhq/core-sdk/adapter";
import { z } from "zod";
import { chatId, msgId, messageText } from "./reads.js";
import type { WriteArgs } from "./send.js";

// What every send says of how it goes out: the kernel files it, the AI reviewer reads it, and the account's pace (30 an hour) applies.
const FILED = " Filed for approval: the AI reviewer reads every call, and the outcome lands on your task. Sends are rate-capped.";
const WITH_TEXT = `${FILED} Pass your current task's context in the text.`;

const FORWARD = "a native forward carries someone else's message and can carry no agent signature, and an agent's send from the owner's account is always signed";

// `toSend`: the arguments the send takes, from a tool whose own arguments differ (the kernel's summoned reply).
export type Write = { description: string; decl: SendDecl; input: z.ZodObject; destructive: boolean; toSend?: (args: Record<string, unknown>) => WriteArgs };

// The kernel's summoned reply names the message it answers by its event id, `<chat id>:<message id>`.
const eventMessage = z.string().regex(/^-?[0-9]{1,20}:[0-9]{1,20}$/);
const SUMMONED = "The kernel's own: a summoned agent's answer, as a reply to the message it was summoned by, in that chat. Agents never call it; their final message on a summoned task is the reply.";

export const WRITES: Record<string, Write> = {
  telegram_send: { description: `Send a message as the owner.${WITH_TEXT}`, decl: { signs: "text" }, input: z.strictObject({ chat_id: chatId, text: messageText }), destructive: true },
  telegram_reply: { description: `Reply to a message as the owner.${WITH_TEXT}`, decl: { signs: "text" }, input: z.strictObject({ chat_id: chatId, reply_to_message_id: msgId, text: messageText }), destructive: true },
  telegram_react: { description: `React to a message with an emoji as the owner.${FILED}`, decl: { none: "a reaction carries no message text" }, input: z.strictObject({ chat_id: chatId, message_id: msgId, emoji: z.string().min(1).max(16) }), destructive: true },
  telegram_forward: { description: "Forward one message to a chat as the owner. Agents cannot forward: send a new message with a note.", decl: { refuse: FORWARD }, input: z.strictObject({ from_chat_id: chatId, message_id: msgId, chat_id: chatId }), destructive: true },
  telegram_edit_own: { description: `Edit one of the owner's own messages.${WITH_TEXT}`, decl: { signs: "text" }, input: z.strictObject({ chat_id: chatId, message_id: msgId, text: messageText }), destructive: true },
  telegram_delete_own: { description: `Delete one of the owner's own messages for everyone.${FILED}`, decl: { none: "a delete carries no message text" }, input: z.strictObject({ chat_id: chatId, message_id: msgId }), destructive: true },
  telegram_delete_incoming: { description: `Delete someone else's message in a chat for everyone.${FILED}`, decl: { none: "a delete carries no message text" }, input: z.strictObject({ chat_id: chatId, message_id: msgId }), destructive: true },
  telegram_delete_chat: { description: `Delete a private conversation and its messages for both sides, removing it from your chat list. Private chats only.${FILED}`, decl: { none: "a chat deletion carries no message text" }, input: z.strictObject({ chat_id: chatId }), destructive: true },
  telegram_block_user: { description: `Block a sender (a private chat's other party) on the owner's Telegram.${FILED}`, decl: { none: "a block carries no message text" }, input: z.strictObject({ chat_id: chatId }), destructive: true },
  telegram_summon_reply: {
    description: SUMMONED,
    decl: { signs: "text" },
    input: z.strictObject({ conversation: z.string().max(500), message: eventMessage, text: messageText }),
    destructive: true,
    toSend: (a) => {
      const [chat = "", id = ""] = String(a.message).split(":");
      return { chat_id: chat, reply_to_message_id: id, text: String(a.text) };
    },
  },
  // The kernel's acknowledgement of a summons: 👀 on the summoning message, at once (it takes no place in the account's pace).
  telegram_summon_react: {
    description: "The kernel's own: 👀 on the message a summons came in by, so the owner sees it was picked up. Agents never call it.",
    decl: { none: "the kernel's 👀 on a summoning message carries no text" },
    input: z.strictObject({ account: z.string().max(200).optional(), conversation: z.string().max(500), message: eventMessage, emoji: z.literal("eyes") }),
    destructive: false,
    toSend: (a) => {
      const [chat = "", id = ""] = String(a.message).split(":");
      return { chat_id: chat, message_id: id, emoji: "👀" };
    },
  },
  telegram_save_draft: { description: "Save a draft in a chat's input box for the owner to review and send. Sends nothing.", decl: { none: "a draft is saved unsent in the owner's own input box and carries no agent signature" }, input: z.strictObject({ chat_id: chatId, text: messageText, reply_to_message_id: msgId.optional() }), destructive: false },
};
