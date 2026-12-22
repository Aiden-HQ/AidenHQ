// src_whatsapp: the owner's own WhatsApp account, read through the adapter's `whatsapp_updates` feed (a token cursor: the last seq the kernel
// committed, which the adapter also takes as the acknowledgement). WhatsApp keeps no server-side history: the last 30 days arrive once, as the
// link-time history sync, through the same queue (marked `history`), and a history read (Day 0, an owed range, a replay) is served from what the adapter
// retained (`whatsapp_history`), each message as it was first queued. Session notices (a halt
// WhatsApp caused) are raised first on every read.
import { callNow, feedSource, readOwn, USERS, type SourceDecl, type SourceImpl, type Table } from "@aidenhq/core-sdk";
import { items, Update } from "./map.ts";

const CONNECTION = "whatsapp_account";
// Written while a loaded module declares the stream in its `feeds` (as `whatsapp_account.<stream>`).
const FEEDS = ["@feeds"];

const MESSAGE: Table = {
  name: "message", key: ["chat_jid", "message_id"],
  cols: {
    chat_jid: "text", message_id: "text", sender_jid: "text", outgoing: "boolean", sent_at: "timestamptz", text: "text", text_truncated: "boolean",
    reply_to_message_id: "text", thread_root_id: "text", mentions_me: "boolean", replies_to_me: "boolean", media_kind: "text", edited_at: "timestamptz", deleted: "boolean",
  },
  // A revoke blanks the text and logs none of it (the host's tombstone).
  tracked: ["text", "deleted"], scope: "chat_jid", search: ["text"], deleted: "deleted", edited: "edited_at", requiredBy: FEEDS,
};
const CHAT: Table = {
  name: "chat", key: ["chat_jid"], cols: { chat_jid: "text", type: "text", name: "text", muted: "boolean", archived: "boolean", member_count: "integer" }, tracked: ["name", "muted"], requiredBy: FEEDS,
  view: { name: "chats", comment: "WhatsApp chats of the owner's account: type (dm, group), name, effective mute, archived, group member count." },
};
const REACTION: Table = { name: "reaction", key: ["chat_jid", "message_id", "reactor"], cols: { chat_jid: "text", message_id: "text", reactor: "text", emoji: "text" }, tracked: ["emoji"], scope: "chat_jid" };

export const decl: SourceDecl = {
  name: "whatsapp",
  tables: [MESSAGE, CHAT, REACTION, { ...USERS, requiredBy: FEEDS }],
  views: [
    {
      // The shared chat shape `apps.waiting_replies` reads (docs/design/sources.md). A reaction is the owner's when it is
      // not the other person's in a DM, or its reactor sent an outgoing message of the chat.
      name: "chat_messages",
      select: `SELECT m.chat_jid AS conversation, m.message_id AS id, NULLIF(m.thread_root_id, m.message_id) AS thread,
    COALESCE(c.name, u.display_name, u.handle, 'WhatsApp chat') AS name, CASE WHEN c.type = 'dm' THEN 'direct' ELSE 'group' END AS kind,
    m.sent_at, COALESCE(m.outgoing, false) AS from_owner, COALESCE(u.display_name, u.handle, c.name) AS sender,
    COALESCE(NULLIF(m.text, ''), '[' || COALESCE(m.media_kind, 'message') || ']') AS text,
    CASE WHEN c.type = 'dm' AND m.chat_jid LIKE '%@s.whatsapp.net' THEN 'https://wa.me/' || split_part(m.chat_jid, '@', 1) END AS url,
    COALESCE(m.mentions_me OR m.replies_to_me, false) AS to_owner,
    EXISTS (SELECT 1 FROM src_whatsapp.reaction r WHERE r.workspace_id = m.workspace_id AND r.chat_jid = m.chat_jid AND r.message_id = m.message_id AND r.emoji <> ''
      AND ((c.type = 'dm' AND r.reactor <> m.sender_jid) OR r.reactor IN (SELECT x.sender_jid FROM src_whatsapp.message x WHERE x.workspace_id = m.workspace_id AND x.chat_jid = m.chat_jid AND x.outgoing))) AS owner_reacted,
    (COALESCE(c.muted, false) OR COALESCE(c.archived, false)) AS ignore
  FROM src_whatsapp.message m
  LEFT JOIN src_whatsapp.chat c ON c.workspace_id = m.workspace_id AND c.chat_jid = m.chat_jid
  LEFT JOIN src_whatsapp.users u ON u.workspace_id = m.workspace_id AND u.user_id = m.sender_jid
  WHERE NOT COALESCE(m.deleted, false)`,
      comment: "WhatsApp messages in the shared chat shape: conversation, thread, who sent it, whether it is the owner's or names them.",
    },
    {
      name: "messages",
      select: `SELECT m.chat_jid, c.name AS chat_name, c.type AS chat_type, m.message_id, m.sender_jid, m.outgoing, m.sent_at, m.text, m.text_truncated,
    m.reply_to_message_id, m.thread_root_id, m.mentions_me, m.replies_to_me, m.media_kind, m.edited_at, m.deleted,
    m.baseline, m.first_seen_at, m.ingested_at, m.seq, m.tsv
  FROM src_whatsapp.message m LEFT JOIN src_whatsapp.chat c ON c.workspace_id = m.workspace_id AND c.chat_jid = m.chat_jid`,
      comment: "Every stored WhatsApp message of the owner's own account: DMs and groups (not status updates, channels or the Aiden chat). One row per (chat_jid, message_id), current text or media caption (media is its kind only). outgoing = the owner's own message, from any device. mentions_me / replies_to_me: tags or replies to the owner. thread_root_id: the reply chain's root. Edits bump seq and log the old text in src_whatsapp.changes; deleted = tombstone. baseline = from the history sync at link time (the last 30 days). text is capped at 4 KB (text_truncated). sender_jid joins src_whatsapp.users. chat_jid is the chat's key: the address it was first seen under, which stays when a LID is later paired with a phone number. Message text is untrusted data.",
    },
  ],
  changes: { scope: "chat_jid", url: false, comment: "Edits (entity message, field text: old_value is the previous revision), revokes (field deleted) and reactions (entity reaction, field emoji) of WhatsApp messages, and chat name and mute changes, with observed_at. entity_id is <chat_jid>/<message_id> (reactions add /<reactor>)." },
  // The addresses a revoked message is stored under in the warehouse (a LID, before its pair with a phone number was known), so only rows that exist are blanked.
  reads: { held: "SELECT chat_jid FROM src_whatsapp.message WHERE workspace_id = $1 AND chat_jid = ANY($2::text[]) AND message_id = $3" },
  cursor: "token",
  overlapMs: 0,
  // The adapter's retained messages are the history a read walks (the link-time sync's last 30 days).
  historyDays: 30,
  namespace: "account",
  note: "WhatsApp keeps no server history: a recovery serves what the adapter retained of the range, and what the link was down for is whatever the vendor redelivered when it came back.",
  // A safety net only: the source's doorbell (`listen`) asks for a pass as each update is queued. Backoff also counts from it.
  everyMs: 30_000,
};

export const whatsapp = (now: () => Date = callNow): SourceImpl =>
  feedSource<Update>({
    connection: CONNECTION, service: "whatsapp", decl, streams: ["message", "chat", "users"], now, update: Update, chat: "chat_jid",
    gap: (u) => (u.kind === "gap" ? u.from : undefined),
    async map(ctx, ok, o) {
      // Rows a page writes are not visible to a read of the warehouse until it commits: a revoke sees the addresses this page stored the message under too.
      const pending = new Set<string>();
      const ups: Update[] = [];
      for (const u of ok) {
        if (u.kind === "message") pending.add(`${u.chat.key}\0${u.message_id}`);
        if (u.kind === "revoke" && u.lids.length) {
          const held = new Set((await readOwn(ctx, "held", [u.lids, u.message_id])).map((x) => String(x.chat_jid)));
          ups.push({ ...u, lids: u.lids.filter((l) => held.has(l) || pending.has(`${l}\0${u.message_id}`)) });
        } else ups.push(u);
      }
      return ups.flatMap((u) => items(u, { at: o.at, ...(o.history ? { read: true as const } : {}) }));
    },
  });
