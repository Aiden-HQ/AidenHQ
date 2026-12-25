// The adapter's normalized updates (adapter/src/updates.ts) as the source reads them, and the rows and events each one becomes. Which messages wake
// triage is a fixed rule here: a muted group only when it tags or replies to the owner; DMs and the owner's own words always.
import { capText, z, type Addressing, type Item, type Row } from "@aidenhq/core-sdk";

// An event's text, cut to 2 KB: `truncated` only when it was cut.
const eventText = (s: string) => {
  const t = capText(s, 2000);
  return { text: t.text, ...(t.truncated ? { truncated: true } : {}) };
};

const Chat = z.object({ jid: z.string(), key: z.string(), type: z.enum(["dm", "group"]), name: z.string().nullable(), muted: z.boolean(), archived: z.boolean(), member_count: z.number().int().nullable() });
const seq = { seq: z.number().int() };
export const Update = z.discriminatedUnion("kind", [
  z.object({ ...seq, kind: z.literal("message"), chat: Chat, message_id: z.string(), at: z.iso.datetime({ offset: true }), sender: z.string().nullable(), sender_name: z.string().nullable(), outgoing: z.boolean(), from_owner: z.boolean(), text: z.string().nullable(), media_kind: z.string().nullable(), reply_to_message_id: z.string().nullable(), thread_root_id: z.string().nullable(), mentions_me: z.boolean(), replies_to_me: z.boolean(), mentions: z.array(z.string()).default([]), reply_to_sender: z.string().nullable().default(null), history: z.boolean(), agent_sent: z.boolean().default(false) }),
  z.object({ ...seq, kind: z.literal("owner_message"), chat: z.string(), message_id: z.string(), at: z.iso.datetime({ offset: true }), text: z.string(), reply_to_message_id: z.string().nullable() }),
  z.object({ ...seq, kind: z.literal("edit"), chat: Chat, message_id: z.string(), text: z.string().nullable(), at: z.iso.datetime({ offset: true }), revision: z.string(), stale: z.literal(true).optional() }),
  z.object({ ...seq, kind: z.literal("revoke"), chat: Chat, message_id: z.string(), lids: z.array(z.string()) }),
  z.object({ ...seq, kind: z.literal("reaction"), chat: Chat, message_id: z.string(), reactor: z.string(), emoji: z.string(), from_me: z.boolean().optional() }),
  z.object({ ...seq, kind: z.literal("chat"), chat: Chat }),
  z.object({ ...seq, kind: z.literal("gap"), from: z.iso.datetime({ offset: true }).nullable() }),
  z.object({ ...seq, kind: z.literal("user"), jid: z.string(), name: z.string().nullable(), push_name: z.string().nullable() }),
]);
export type Update = z.infer<typeof Update>;
type ChatFacts = z.infer<typeof Chat>;

const chatRow = (c: ChatFacts): Row => ({ chat_jid: c.key, type: c.type, name: c.name, muted: c.muted, archived: c.archived, member_count: c.member_count });

/** Whom a message concerns, as WhatsApp addresses them: the other person of a private chat; in a group, who it replies to and who it tags. */
const parties = (u: Extract<Update, { kind: "message" }>): string[] => [...new Set(u.chat.type === "dm" ? [u.chat.jid] : [...(u.reply_to_sender ? [u.reply_to_sender] : []), ...u.mentions])].slice(0, 200);

const OWNER_LINE_MAX = 3_900;

/** What one update becomes. `at` is the time of an update that carries none: the pass's own. */
/** `read`: a history read, where the owner's line is stamped with its own time (a live pass stamps its own, since a line older than the first read would be taken for baseline). */
/** Who a message is addressed to, as WhatsApp says it: a DM or a group (its member count), the owner mentioned or replied to; the rest unknown (null), never guessed. */
const addressingOf = (c: z.infer<typeof Chat>, u: { mentions_me: boolean; replies_to_me: boolean }): Addressing => ({
  conversation: c.type === "dm" ? "direct" : "group",
  conversation_size: c.type === "dm" ? 2 : c.member_count && c.member_count > 0 ? c.member_count : null,
  mentions_owner: u.mentions_me,
  mentions_others: null,
  group_mention: null,
  reply_to_owner: u.replies_to_me,
  owner_in_thread: null,
  owner_active_recent: null,
  external: null,
});

export function items(u: Update, o: { at: string; read?: true }): Item[] {
  // A gap marker is the source's to act on (it tells core); it is no row and no event.
  if (u.kind === "gap") return [];
  if (u.kind === "user") return [{ at: o.at, table: "users", row: { user_id: u.jid, handle: u.jid.endsWith("@s.whatsapp.net") ? (u.jid.split("@")[0] ?? null) : null, display_name: u.name || u.push_name || null, email: null, is_bot: false } }];
  // What the owner wrote in their Aiden group: an event for the module's own subscriber, never a row (the group is not a source).
  if (u.kind === "owner_message") {
    // News when the pass reads it, whatever its own time (a line written before the source's first read would be taken for baseline and lost).
    // A line over the cap is never cut into an instruction: it carries its first words and `too_long`, and the owner is told to send it shorter.
    const long = [...u.text].length > OWNER_LINE_MAX;
    return [{ at: o.read ? u.at : o.at, events: [{ resource: u.chat, id: `${u.chat}:${u.message_id}`, kind: "owner_message", author: "owner", text: long ? [...u.text].slice(0, 200).join("") : u.text, from_owner: true, data: { ...(u.reply_to_message_id ? { reply_to_message_id: u.reply_to_message_id } : {}), ...(long ? { too_long: true } : {}) } }] }];
  }
  const c = u.chat;
  const chat: Item = { at: o.at, table: "chat", row: chatRow(c) };
  const key = (id: string, chat_jid = c.key): Row => ({ chat_jid, message_id: id });
  switch (u.kind) {
    case "chat":
      return [chat];
    case "message": {
      const t = capText(u.text);
      const kind = u.media_kind ?? "message";
      // A message with no text or caption is stored, never an event. A history message is an event like any other: the kernel keeps what is older than the connect as baseline, and a message of a stretch the link was down is news.
      const event = !u.agent_sent && u.text !== null && (c.type === "dm" || u.outgoing || !c.muted || u.mentions_me || u.replies_to_me);
      const labels = [c.type, ...(c.muted ? ["muted"] : []), ...(u.mentions_me ? ["mentions_me"] : []), ...(u.replies_to_me ? ["replies_to_me"] : []), ...(u.outgoing ? ["outgoing"] : [])];
      // The sender is a person in the warehouse too, under the name the account knows them by.
      const person: Item[] = !u.outgoing && u.sender ? items({ seq: u.seq, kind: "user", jid: u.sender, name: u.sender_name, push_name: null }, o) : [];
      return [chat, ...person, {
        at: u.at, table: "message",
        row: { ...key(u.message_id), sender_jid: u.sender, outgoing: u.outgoing, sent_at: u.at, text: t.text, text_truncated: t.truncated, reply_to_message_id: u.reply_to_message_id, thread_root_id: u.thread_root_id, mentions_me: u.mentions_me, replies_to_me: u.replies_to_me, media_kind: u.media_kind, edited_at: null, deleted: false },
        ...(event ? { events: [{
          resource: c.jid, id: `${c.key}:${u.message_id}`, kind: "message", parties: parties(u), ...(u.sender ? { author: u.sender } : {}), ...eventText(u.text ?? `[${kind}]`), from_owner: u.from_owner, labels, addressing: addressingOf(c, u),
          data: { chat_type: c.type, ...(c.name ? { resource_name: c.name.slice(0, 120) } : {}), mentions_me: u.mentions_me, replies_to_me: u.replies_to_me, outgoing: u.outgoing, ...(u.thread_root_id ? { thread: u.thread_root_id } : {}) },
        }] } : {}),
      }];
    }
    case "edit": {
      // An edit older than the text the message holds is not news: the warehouse already has the newer text, and an event would read as the newest revision.
      if (u.stale) return [];
      const t = capText(u.text);
      // The message is the object; the edit's time and a hash of its text are the transition: a redelivered edit is the same event, a later one (or another in the same second) another.
      const event = { resource: c.jid, id: `${c.key}:${u.message_id}`, kind: "message", revision: u.revision, ...(c.type === "dm" ? { parties: [c.jid] } : {}), ...eventText(u.text ?? "") };
      return [{ at: o.at, table: "message", row: { ...key(u.message_id), text: t.text, text_truncated: t.truncated, edited_at: u.at }, events: [event] }];
    }
    case "revoke":
      // The message under every address the chat went by: rows written under a LID before the pair was known are blanked too.
      return [c.key, ...u.lids].map((jid) => ({ at: o.at, table: "message", row: { ...key(u.message_id, jid), text_truncated: false, deleted: true }, tombstone: true as const, ...(jid === c.key ? { events: [{ resource: c.jid, id: `${c.key}:${u.message_id}`, kind: "message", revision: "deleted", deleted: true }] } : {}) }));
    case "reaction":
      return [{ at: o.at, table: "reaction", row: { ...key(u.message_id), reactor: u.reactor, emoji: u.emoji, from_me: u.from_me ?? null } }];
  }
}
