// What ingest tells the module's source, through the adapter's update queue (`updateFeed`, @aidenhq/core-sdk/adapter), served by `whatsapp_updates`.

export type Chat = { jid: string; /** The chat's identity in rows and event ids: the address it was first seen under, which never changes. */ key: string; type: "dm" | "group"; name: string | null; muted: boolean; archived: boolean; member_count: number | null };

/** Every update names its chat, canonical JID. `history`: from the link-time history sync, so the source stores it without waking anyone. */
export type Update =
  | { kind: "message"; chat: Chat; message_id: string; at: string; sender: string | null; /** The sender's contact or push name, when known. */ sender_name: string | null; outgoing: boolean; from_owner: boolean; text: string | null; media_kind: string | null; reply_to_message_id: string | null; thread_root_id: string | null; mentions_me: boolean; replies_to_me: boolean; /** Others the message tags by address (the owner left out). */ mentions: string[]; /** Who it replies to (not the owner), when known. */ reply_to_sender: string | null; history: boolean; /** The agent's own send, stored and never an event. */ agent_sent: boolean }
  /** What the owner wrote in their Aiden group (`chat` is its canonical JID), with the message it quotes. */
  | { kind: "owner_message"; chat: string; message_id: string; at: string; text: string; reply_to_message_id: string | null }
  | { kind: "edit"; chat: Chat; message_id: string; text: string | null; at: string; /** edit time and a hash of the text */ revision: string; /** An edit older than the one the message holds: announced, never written over the newer text. */ stale?: true }
  | { kind: "revoke"; chat: Chat; message_id: string; /** Where the message was first stored, before its chat's LID was paired with a phone number. */ lids: string[] }
  | { kind: "reaction"; chat: Chat; message_id: string; reactor: string; emoji: string; from_me: boolean }
  | { kind: "chat"; chat: Chat }
  /** What the session could not prove is owed: the source tells core, which owes the range from `from` (the last moment the link was alive) or its own coverage point. */
  | { kind: "gap"; from: string | null }
  | { kind: "user"; jid: string; name: string | null; push_name: string | null };
