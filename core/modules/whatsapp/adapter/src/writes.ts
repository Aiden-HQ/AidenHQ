// The write tools and what each declares (`sends`, as the manifest does): the one table the server registers through `adapterGuard`, so
// no write handler can be reached without the kernel's signature, the ledger's claim and (for `signs`) the agent signature.
// Input schemas are strict and carry no defaults or transforms: the kernel's digest is over the arguments exactly as received.
import type { SendDecl } from "@aidenhq/core-sdk/adapter";
import { z } from "zod";
import { jid, messageText, msgId } from "./reads.js";
import type { WriteArgs } from "./send.js";

// One emoji sequence and nothing else: a reaction declares no text, so its field must not carry words.
const emoji = z.string().regex(/^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{FE0F}\u{200D}]{1,16}$/u);

// What every send says of how it goes out: the kernel files it, the AI reviewer reads it, and the account's pace (30 an hour) applies.
const FILED = " Filed for approval: the AI reviewer reads every call, and the outcome lands on your task. Sends are rate-capped.";
const WITH_TEXT = `${FILED} Pass your current task's context in the text.`;

const FORWARD = "a native forward carries someone else's words and can carry no agent signature, and an agent's send from the owner's account is always signed";

// `toSend`: the arguments the send takes, from a tool whose own arguments differ (the kernel's summoned reply).
type Write = { description: string; decl: SendDecl; input: z.ZodObject; destructive: boolean; toSend?: (args: Record<string, unknown>) => WriteArgs };

// The kernel's summoned reply names the message it answers by its event id, `<chat jid>:<message id>`.
const eventMessage = z.string().regex(/^[0-9A-Za-z_-]{1,64}@(s\.whatsapp\.net|lid|g\.us):[0-9A-Za-z]{1,64}$/);
const SUMMONED = "The kernel's own: a summoned agent's answer, as a reply to the message it was summoned by, in that chat. Agents never call it; their final message on a summoned task is the reply.";

export const WRITES: Record<string, Write> = {
  whatsapp_send: { description: `Send a message as the owner.${WITH_TEXT}`, decl: { signs: "text" }, input: z.strictObject({ chat_id: jid, text: messageText }), destructive: true },
  whatsapp_reply: { description: `Reply to a message as the owner.${WITH_TEXT}`, decl: { signs: "text" }, input: z.strictObject({ chat_id: jid, reply_to_message_id: msgId, text: messageText }), destructive: true },
  whatsapp_summon_reply: {
    description: SUMMONED,
    decl: { signs: "text" },
    input: z.strictObject({ conversation: z.string().max(500), message: eventMessage, text: messageText }),
    destructive: true,
    toSend: (a) => {
      const m = String(a.message);
      const at = m.lastIndexOf(":");
      return { chat_id: m.slice(0, at), reply_to_message_id: m.slice(at + 1), text: String(a.text) };
    },
  },
  // The kernel's acknowledgement of a summons: 👀 on the summoning message, at once (it takes no place in the account's pace).
  whatsapp_summon_react: {
    description: "The kernel's own: 👀 on the message a summons came in by, so the owner sees it was picked up. Agents never call it.",
    decl: { none: "the kernel's 👀 on a summoning message carries no text" },
    input: z.strictObject({ account: z.string().max(200).optional(), conversation: z.string().max(500), message: eventMessage, emoji: z.literal("eyes") }),
    destructive: false,
    toSend: (a) => {
      const m = String(a.message);
      const at = m.lastIndexOf(":");
      return { chat_id: m.slice(0, at), message_id: m.slice(at + 1), emoji: "👀" };
    },
  },
  whatsapp_react: { description: `React to a message with an emoji as the owner.${FILED}`, decl: { none: "a reaction carries no message text" }, input: z.strictObject({ chat_id: jid, message_id: msgId, emoji }), destructive: true },
  whatsapp_forward: { description: "Forward one stored message to a chat as the owner. Agents cannot forward: send a new message with a note.", decl: { refuse: FORWARD }, input: z.strictObject({ from_chat_id: jid, message_id: msgId, chat_id: jid }), destructive: true },
  whatsapp_edit_own: { description: `Edit one of the owner's own messages.${WITH_TEXT}`, decl: { signs: "text" }, input: z.strictObject({ chat_id: jid, message_id: msgId, text: messageText }), destructive: true },
  whatsapp_delete_own: { description: `Delete one of the owner's own messages for everyone.${FILED}`, decl: { none: "a delete carries no message text" }, input: z.strictObject({ chat_id: jid, message_id: msgId }), destructive: true },
  send_notice: { description: "Tell the owner something in their own WhatsApp: the Aiden chat, a group that holds only them.", decl: { none: "a notice to the owner's own account, from Aiden, with no other reader" }, // The kernel's notice carries its kind and what a channel may draw from it (the task, a question's options, a decision's id); only the text is sent.
    input: z.strictObject({ text: messageText, kind: z.string().max(40).optional(), task: z.string().max(100).optional(), wait: z.string().max(500).optional(), questions: z.array(z.string().max(200)).max(5).optional(), decision: z.record(z.string(), z.unknown()).optional() }),
    destructive: false,
  },
};
