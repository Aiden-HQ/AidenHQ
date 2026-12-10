// What ingest tells the module's source, through the adapter's update queue (`updateFeed`, @aidenhq/core-sdk/adapter), served by `telegram_updates`.

export type Chat = { id: string; type: "dm" | "group" | "channel"; title: string; muted: boolean; folders: string[]; archived: boolean };
export type Media = { kind: string; size?: number; file_name?: string };
type Reaction = { reaction: string; count: number; mine: boolean };

/** Every update names its chat: whether a chat is stored at all is the source's policy. */
export type Update =
  | { kind: "message"; chat: Chat; message_id: string; at: string; sender_id: string; outgoing: boolean; from_owner: boolean; bot: boolean; text: string | null; media: Media | null; reply_to_message_id: string | null; thread_root_id: string | null; topic_id: string | null; mentions_me: boolean; replies_to_me: boolean; agent_sent: boolean; /** An agent send was still open in this chat: the message is not attested as the owner's. */ attribution?: "unresolved"; edit_date: number }
  | { kind: "edit"; chat: Chat; message_id: string; text: string | null; media: Media | null; edit_date: string; /** edit time and a hash of the text */ revision: string }
  | { kind: "edited"; chat: Chat; message_id: string; at: string }
  | { kind: "delete"; chat: Chat; message_ids: string[] }
  | { kind: "reaction"; chat: Chat; message_id: string; reactions: Reaction[] }
  | { kind: "chat"; chat: Chat }
  | { kind: "user"; user_id: string; handle: string | null; display_name: string | null; is_bot: boolean };
