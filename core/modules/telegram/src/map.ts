// The adapter's normalized updates (adapter/src/updates.ts) as the source reads them, and the rows and events each one becomes. Which chats are
// stored, and which messages wake triage, is decided here from the `telegram_muted` setting; the adapter decided only what needs TDLib.
import { capText, z, type Addressing, type Item, type Row } from "@aidenhq/core-sdk";

// An event's text, cut to 2 KB: `truncated` only when it was cut.
const eventText = (s: string) => {
  const t = capText(s, 2000);
  return { text: t.text, ...(t.truncated ? { truncated: true } : {}) };
};

const Chat = z.object({ id: z.string(), type: z.enum(["dm", "group", "channel"]), title: z.string(), muted: z.boolean(), folders: z.array(z.string()), archived: z.boolean(), bot: z.boolean().optional() });
const Media = z.object({ kind: z.string(), size: z.number().optional(), file_name: z.string().optional() }).nullable();
const seq = { seq: z.number().int() };
export const Update = z.discriminatedUnion("kind", [
  z.object({ seq: z.number().int().optional(), kind: z.literal("message"), chat: Chat, message_id: z.string(), at: z.iso.datetime({ offset: true }), sender_id: z.string(), outgoing: z.boolean(), from_owner: z.boolean(), bot: z.boolean(), text: z.string().nullable(), media: Media, reply_to_message_id: z.string().nullable(), thread_root_id: z.string().nullable(), topic_id: z.string().nullable(), mentions_me: z.boolean(), replies_to_me: z.boolean(), agent_sent: z.boolean(), mentioned: z.array(z.string()).default([]), reply_to_sender: z.string().nullable().default(null), attribution: z.literal("unresolved").optional() }),
  z.object({ ...seq, kind: z.literal("edit"), chat: Chat, message_id: z.string(), text: z.string().nullable(), media: Media, edit_date: z.iso.datetime({ offset: true }), revision: z.string() }),
  z.object({ ...seq, kind: z.literal("edited"), chat: Chat, message_id: z.string(), at: z.iso.datetime({ offset: true }) }),
  z.object({ ...seq, kind: z.literal("delete"), chat: Chat, message_ids: z.array(z.string()) }),
  z.object({ ...seq, kind: z.literal("purge"), chat: Chat }),
  z.object({ ...seq, kind: z.literal("reaction"), chat: Chat, message_id: z.string(), reactions: z.array(z.object({ reaction: z.string(), count: z.number(), mine: z.boolean() })) }),
  z.object({ ...seq, kind: z.literal("chat"), chat: Chat }),
  z.object({ ...seq, kind: z.literal("gap"), from: z.iso.datetime({ offset: true }).nullable() }),
  z.object({ ...seq, kind: z.literal("user"), user_id: z.string(), handle: z.string().nullable(), display_name: z.string().nullable(), is_bot: z.boolean() }),
]);
export type Update = z.infer<typeof Update>;
type ChatFacts = z.infer<typeof Chat>;
export type Muted = "tagged" | "all";

/** A muted channel is left out unless the owner asked for all of them. */
export const stores = (c: Pick<ChatFacts, "type" | "muted">, muted: Muted) => !(c.type === "channel" && c.muted && muted === "tagged");

const content = (text: string | null, media: z.infer<typeof Media>): Row => {
  const t = capText(text);
  const m = media === null ? null : { kind: media.kind, ...(media.size === undefined ? {} : { size: media.size }), ...(media.file_name === undefined ? {} : { file_name: media.file_name }) };
  return { text: t.text, text_truncated: t.truncated, media_kind: media?.kind ?? null, media: m };
};
const chatRow = (c: ChatFacts): Row => ({ chat_id: c.id, type: c.type, title: c.title, muted: c.muted, folders: c.folders, archived: c.archived, member_count: null });

/** Whom a message concerns, as Telegram names them: the other person of a private chat; in a group, who it replies to and who it tags by name. */
const parties = (u: Extract<Update, { kind: "message" }>): string[] => [...new Set(u.chat.type === "dm" ? [u.chat.id] : [...(u.reply_to_sender ? [u.reply_to_sender] : []), ...u.mentioned])].slice(0, 200);

// A chat with a bot is machine correspondence on both sides. Not `bot`: the owner wrote their own side, and may summon an agent there.
const machine = (c: ChatFacts): Row => (c.bot ? { automated: true } : {});

const KIND = { dm: "direct", group: "group", channel: "channel" } as const;
/**
 * Who a message is addressed to, as Telegram says it: TDLib's own `mentions_me` and `replies_to_me`, and the users it tags.
 * Telegram gives no thread participation, group size or group handle here, so those are unknown (null), never guessed.
 */
export const addressingOf = (u: Extract<Update, { kind: "message" }>): Addressing => ({
  conversation: KIND[u.chat.type],
  conversation_size: u.chat.type === "dm" ? 2 : null,
  mentions_owner: u.mentions_me,
  mentions_others: u.mentioned.length > 0,
  group_mention: null,
  reply_to_owner: u.replies_to_me,
  owner_in_thread: null,
  owner_active_recent: null,
  external: null,
});

/** What one update becomes. `at` is the time of an update that carries none: the pass's own. */
export function items(u: Update, o: { muted: Muted; at: string }): Item[] {
  // A gap marker is the source's to act on (it tells core); it is no row and no event.
  if (u.kind === "gap") return [];
  if (u.kind === "user") return [{ at: o.at, table: "users", row: { user_id: u.user_id, handle: u.handle, display_name: u.display_name, email: null, is_bot: u.is_bot } }];
  // A delete applies to a message stored while its chat was unmuted, whatever the policy says now.
  if (u.kind !== "delete" && !stores(u.chat, o.muted)) return [];
  const chat: Item = { at: o.at, table: "chat", row: chatRow(u.chat) };
  const key = (id: string): Row => ({ chat_id: u.chat.id, message_id: id });
  switch (u.kind) {
    case "chat":
      return [chat];
    case "message": {
      const c = u.chat;
      const shown = u.text ?? `[${u.media?.kind ?? "message"}]`;
      // A message with no text or caption is stored, never an event, as is an agent's own send.
      const event = !u.agent_sent && u.text !== null && (c.type === "dm" || u.outgoing || !c.muted || o.muted === "all" || u.mentions_me || u.replies_to_me);
      const thread = u.topic_id !== null ? `t${u.topic_id}` : u.thread_root_id;
      const row: Row = {
        ...key(u.message_id), sender_id: u.sender_id, outgoing: u.outgoing, sent_at: u.at, ...content(u.text, u.media), reply_to_message_id: u.reply_to_message_id, thread_root_id: u.thread_root_id,
        topic_id: u.topic_id, mentions_me: u.mentions_me, replies_to_me: u.replies_to_me, edited_at: null, deleted: false,
      };
      const labels = [c.type, ...(c.muted ? ["muted"] : []), ...(u.mentions_me ? ["mentions_me"] : []), ...(u.replies_to_me ? ["replies_to_me"] : []), ...(u.outgoing ? ["outgoing"] : [])];
      return [chat, {
        at: u.at, table: "message", row,
        ...(event ? { events: [{
          resource: c.id, id: `${c.id}:${u.message_id}`, kind: "message", parties: parties(u), author: u.sender_id, ...eventText(shown), bot: u.bot, from_owner: u.from_owner, labels, addressing: addressingOf(u),
          data: { chat_type: c.type, ...machine(c), ...(u.attribution ? { attribution: u.attribution } : {}), ...(c.title ? { resource_name: c.title.slice(0, 120) } : {}), mentions_me: u.mentions_me, replies_to_me: u.replies_to_me, outgoing: u.outgoing, ...(thread ? { thread } : {}) },
        }] } : {}),
      }];
    }
    case "edit": {
      // The object is the message; the edit's own time and a hash of its text are the transition (the adapter's queue number does not survive a replaced file): A -> B -> A is three events, a redelivery is the same one.
      const text = u.text ?? "";
      const event = { resource: u.chat.id, id: `${u.chat.id}:${u.message_id}`, kind: "message", revision: u.revision, ...(u.chat.type === "dm" ? { parties: [u.chat.id] } : {}), ...(u.chat.bot ? { data: machine(u.chat) } : {}), ...eventText(text) };
      return [{ at: o.at, table: "message", row: { ...key(u.message_id), ...content(u.text, u.media) }, events: [event] }];
    }
    case "edited":
      return [{ at: o.at, table: "message", row: { ...key(u.message_id), edited_at: u.at } }];
    case "delete":
      return u.message_ids.map((id) => ({ at: o.at, table: "message", row: { ...key(id), text_truncated: false, media: null, deleted: true }, tombstone: true as const, events: [{ resource: u.chat.id, id: `${u.chat.id}:${id}`, kind: "message", revision: "deleted", deleted: true }] }));
    // The source turns a purge into the tombstones of the messages it holds (source.ts): it is no row by itself.
    case "purge":
      return [];
    case "reaction":
      return [{ at: o.at, table: "reaction", row: { ...key(u.message_id), reactions: u.reactions } }];
  }
}
