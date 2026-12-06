// The chat helpers the read tools share: a chat's kind and notification scope, the mute rule, and a message's text with its entities.
// (Which messages are stored or wake triage is the source's, not the adapter's.)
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
