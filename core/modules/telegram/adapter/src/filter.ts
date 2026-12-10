// The chat helpers the read tools share: a chat's kind and notification scope, the mute rule, and a message's text with its entities.
// (Which messages are stored or wake triage is the source's, not the adapter's.)
import type { Me } from "./td.js";
import type * as Td from "./tdlib-types.js";
import { richFormatted } from "./rich.js";

export type ChatKind = "dm" | "group" | "channel" | "secret";
export type Scope = "private" | "group" | "channel";

export function chatKind(type: Td.ChatType): ChatKind {
  switch (type._) {
    case "chatTypePrivate":
      return "dm";
    case "chatTypeSecret":
      return "secret";
    case "chatTypeBasicGroup":
      return "group";
    case "chatTypeSupergroup":
      return type.is_channel ? "channel" : "group";
  }
}

export const SCOPE_TD: Record<Scope, string> = { private: "notificationSettingsScopePrivateChats", group: "notificationSettingsScopeGroupChats", channel: "notificationSettingsScopeChannelChats" };
export const scopeOf = (kind: ChatKind): Scope => (kind === "dm" || kind === "secret" ? "private" : kind);

/** The mute rule itself, given the chat's scope default `mute_for`. */
export const isMuted = (n: Pick<Td.chatNotificationSettings, "use_default_mute_for" | "mute_for">, scopeMuteFor: number): boolean =>
  n.use_default_mute_for ? scopeMuteFor > 0 : n.mute_for > 0;

/** The message's text and its entities: a text message's, a rich message's blocks flattened (rich.ts), or a media caption's. */
export function formatted(content: Td.MessageContent): Td.formattedText | undefined {
  if (content._ === "messageRichMessage") return richFormatted(content.message);
  const c = content as { text?: Td.formattedText; caption?: Td.formattedText }; // as: only the kinds that carry text or a caption are read
  return content._ === "messageText" ? c.text : c.caption;
}

// Telegram's service account: it sends login codes. A code read by an agent would let a second session sign in as the owner outside every gate.
const SERVICE_NOTIFICATIONS = 777000;
/** The chat ids of `TELEGRAM_EXCLUDE_CHATS` (comma-separated, the module's setting as the release passes it): only well-formed ids count. */
export const excludedChats = (raw: string | undefined): Set<number> => new Set((raw ?? "").split(",").map((s) => s.trim()).filter((s) => /^-?\d{1,20}$/.test(s)).map(Number));
export const fromService = (m: Td.message): boolean => m.sender_id._ === "messageSenderUser" && m.sender_id.user_id === SERVICE_NOTIFICATIONS;

/** The owner's own words: sent by them (TDLib's outgoing flag, or their user id: Saved Messages reports its messages as incoming) and not a forward, whose text is someone else's. */
export const ownerAuthored = (m: Td.message, me: Me): boolean => !m.forward_info && (m.is_outgoing || (m.sender_id._ === "messageSenderUser" && m.sender_id.user_id === me.user_id));

export function mentionsMe(m: Td.message, me: Me): boolean {
  if (m.contains_unread_mention) return true;
  const f = formatted(m.content);
  if (!f) return false;
  const names = new Set(me.usernames.map((u) => `@${u.toLowerCase()}`));
  return f.entities.some((e) => (e.type._ === "textEntityTypeMentionName" && e.type.user_id === me.user_id) || (e.type._ === "textEntityTypeMention" && names.has(f.text.slice(e.offset, e.offset + e.length).toLowerCase())));
}

/** The users the message's text tags by name: ids only, for the routing facts (an @username tag names no id without a lookup). */
export function mentionedUsers(m: Td.message): string[] {
  const f = formatted(m.content);
  return [...new Set((f?.entities ?? []).flatMap((e) => (e.type._ === "textEntityTypeMentionName" ? [String(e.type.user_id)] : [])))];
}
