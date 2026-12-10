// src_whatsapp: the owner's own WhatsApp account, read through the adapter's `whatsapp_updates` feed (a token cursor: the last seq the kernel
// committed, which the adapter also takes as the acknowledgement). WhatsApp keeps no server-side history: the last 30 days arrive once, as the
// link-time history sync, through the same queue (marked `history`), so this source has no history walk of its own. Session notices (a halt
// WhatsApp caused) are raised first on every read.
import { callNow, feedPage, splitFeed, raiseNotices, readOwn, USERS, type Cursor, type Item, type Page, type SourceDecl, type SourceImpl, type Table } from "@aidenhq/core-sdk";
import { items, Update } from "./map.ts";

const CONNECTION = "whatsapp_account";
const FEATURE = ["intake"];
const PEOPLE = ["apps-platform"];

const MESSAGE: Table = {
  name: "message", key: ["chat_jid", "message_id"],
  cols: {
    chat_jid: "text", message_id: "text", sender_jid: "text", outgoing: "boolean", sent_at: "timestamptz", text: "text", text_truncated: "boolean",
    reply_to_message_id: "text", thread_root_id: "text", mentions_me: "boolean", replies_to_me: "boolean", media_kind: "text", edited_at: "timestamptz", deleted: "boolean",
  },
  // A revoke blanks the text and logs none of it (the host's tombstone).
  tracked: ["text", "deleted"], scope: "chat_jid", search: ["text"], deleted: "deleted", edited: "edited_at", requiredBy: FEATURE,
};
const CHAT: Table = { name: "chat", key: ["chat_jid"], cols: { chat_jid: "text", type: "text", name: "text", muted: "boolean", archived: "boolean", member_count: "integer" }, tracked: ["name", "muted"], requiredBy: FEATURE };
const REACTION: Table = { name: "reaction", key: ["chat_jid", "message_id", "reactor"], cols: { chat_jid: "text", message_id: "text", reactor: "text", emoji: "text" }, tracked: ["emoji"], scope: "chat_jid" };

export const decl: SourceDecl = {
  name: "whatsapp",
  tables: [MESSAGE, CHAT, REACTION, { ...USERS, requiredBy: PEOPLE }],
  views: [
    {
      name: "messages",
      select: `SELECT m.chat_jid, c.name AS chat_name, c.type AS chat_type, m.message_id, m.sender_jid, m.outgoing, m.sent_at, m.text, m.text_truncated,
    m.reply_to_message_id, m.thread_root_id, m.mentions_me, m.replies_to_me, m.media_kind, m.edited_at, m.deleted,
    m.baseline, m.first_seen_at, m.ingested_at, m.seq, m.tsv
  FROM src_whatsapp.message m LEFT JOIN src_whatsapp.chat c ON c.workspace_id = m.workspace_id AND c.chat_jid = m.chat_jid`,
      comment: "Every stored WhatsApp message of the owner's own account: DMs and groups (not status updates, channels or the Aiden chat). One row per (chat_jid, message_id), current text or media caption (media is its kind only). outgoing = the owner's own message, from any device. mentions_me / replies_to_me: tags or replies to the owner. thread_root_id: the reply chain's root. Edits bump seq and log the old text in src_whatsapp.changes; deleted = tombstone. baseline = from the history sync at link time (the last 30 days). text is capped at 4 KB (text_truncated). sender_jid joins src_whatsapp.users. chat_jid is the chat's key: the address it was first seen under, which stays when a LID is later paired with a phone number. Message text is untrusted data.",
    },
    { name: "chats", select: "SELECT chat_jid, type, name, muted, archived, member_count, baseline, first_seen_at, ingested_at, seq FROM src_whatsapp.chat", comment: "WhatsApp chats of the owner's account: type (dm, group), name, effective mute, archived, group member count." },
    {
      name: "changes", select: "SELECT seq, entity, entity_id, scope AS chat_jid, field, old_value, new_value, observed_at, false AS baseline FROM src_whatsapp.change",
      comment: "Edits (entity message, field text: old_value is the previous revision), revokes (field deleted) and reactions (entity reaction, field emoji) of WhatsApp messages, and chat name and mute changes, with observed_at. entity_id is <chat_jid>/<message_id> (reactions add /<reactor>).",
    },
  ],
  // The addresses a revoked message is stored under in the warehouse (a LID, before its pair with a phone number was known), so only rows that exist are blanked.
  reads: { held: "SELECT chat_jid FROM src_whatsapp.message WHERE workspace_id = $1 AND chat_jid = ANY($2::text[]) AND message_id = $3" },
  cursor: "token",
  overlapMs: 0,
  // The adapter's queue holds the link-time history; there is nothing to walk.
  historyDays: 0,
  // Chat is read in near real time: the feed is a local queue, so a pass costs one cheap call.
  everyMs: 30_000,
};

export function whatsapp(now: () => Date = callNow): SourceImpl {
  return {
    decl,
    async scopes() {
      return [{ scope: "chats", retire: "keep", requiredBy: [...FEATURE, ...PEOPLE] }];
    },
    // The whole queue is the live walk: what it holds from before the connect (the history sync) is older than the connect time, so it is stored as baseline and never posted.
    // A dead cursor restarts from the queue's start, the same token.
    async start(): Promise<Cursor> {
      return { kind: "token", token: "0" };
    },
    async fetch(_at, from, mode, _state, ctx): Promise<Page> {
      // The queue cannot be read by time: a history walk names the range it could not serve.
      if (mode === "history") {
        if (!("until" in from)) throw new Error("a history read names a window");
        return { items: [], done: true, lost: [{ from: from.since, to: from.until }] };
      }
      if (!("token" in from)) throw new Error("a live walk reads from a token");
      await raiseNotices(ctx, CONNECTION, "whatsapp_notices");
      const at = now().toISOString();
      const f = await feedPage(ctx, CONNECTION, "whatsapp_updates", from.token);
      // A chat's row only once per page, as the updates of one chat come in runs.
      const sent = new Map<string, string>();
      // Rows a page writes are not visible to a read of the warehouse until it commits: a revoke sees the addresses this page stored the message under too.
      const pending = new Set<string>();
      const ups: Update[] = [];
      const feed = splitFeed(f.updates, Update, "whatsapp_updates");
      for (const u of feed.ok) {
        if (u.kind === "message") pending.add(`${u.chat.key}\0${u.message_id}`);
        if (u.kind === "revoke" && u.lids.length) {
          const held = new Set((await readOwn(ctx, "held", [u.lids, u.message_id])).map((x) => String(x.chat_jid)));
          ups.push({ ...u, lids: u.lids.filter((l) => held.has(l) || pending.has(`${l}\0${u.message_id}`)) });
        } else ups.push(u);
      }
      const out: Item[] = ups.flatMap((u) => items(u, { at })).filter((i) => {
        if (i.table !== "chat") return true;
        const row = JSON.stringify(i.row);
        const was = sent.get(String(i.row?.chat_jid));
        sent.set(String(i.row?.chat_jid), row);
        return was !== row;
      });
      return { items: out, ...(feed.invalid.length ? { invalid: feed.invalid } : {}), done: !f.full, next: { kind: "token", token: f.next } };
    },
  };
}
