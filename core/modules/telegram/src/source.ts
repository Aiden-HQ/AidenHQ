// src_telegram: the owner's own Telegram account, read through the adapter's `telegram_updates` feed (a token cursor: the last seq the kernel
// committed, which the adapter also takes as the acknowledgement) and, for the first backfill, its `telegram_history` walk (the position travels in
// the history cursor's page: the first backfill, silent, and the kernel's recovery walk of an owed range, announcing). Reads touch no read state. Session notices (a sign-out Telegram made) are raised first on every read.
import { callNow, feedSource, HistoryAnswer, readOwn, readSetting, USERS, z, type HostApi, type SourceDecl, type SourceImpl, type Table } from "@aidenhq/core-sdk";
import { items, stores, Update, type Muted } from "./map.ts";

const CONNECTION = "telegram_account";
// Written while a loaded module declares the stream in its `feeds` (as `telegram_account.<stream>`).
const FEEDS = ["@feeds"];

const MESSAGE: Table = {
  name: "message", key: ["chat_id", "message_id"],
  cols: {
    chat_id: "text", message_id: "text", sender_id: "text", outgoing: "boolean", sent_at: "timestamptz", text: "text", text_truncated: "boolean",
    reply_to_message_id: "text", thread_root_id: "text", topic_id: "text", mentions_me: "boolean", replies_to_me: "boolean", media_kind: "text",
    media: "jsonb", edited_at: "timestamptz", deleted: "boolean",
  },
  // A delete blanks the text and logs none of it (the host's tombstone); a history write never revives a deleted message nor overwrites a newer edit.
  tracked: ["text", "deleted"], scope: "chat_id", search: ["text"], deleted: "deleted", edited: "edited_at", requiredBy: FEEDS,
};
const CHAT: Table = {
  name: "chat", key: ["chat_id"], cols: { chat_id: "text", type: "text", title: "text", muted: "boolean", folders: "jsonb", archived: "boolean", member_count: "integer" },
  tracked: ["title", "muted"], scope: "chat_id", requiredBy: FEEDS,
  view: { name: "chats", comment: "Telegram chats of the owner's account: type (dm, group, channel), title, effective mute (own setting, else the scope default), folder names, archived." },
};
const REACTION: Table = { name: "reaction", key: ["chat_id", "message_id"], cols: { chat_id: "text", message_id: "text", reactions: "jsonb" }, tracked: ["reactions"], scope: "chat_id" };

export const decl: SourceDecl = {
  name: "telegram",
  // Reactions are kept wherever messages are: an owner's reaction answers one.
  tables: [MESSAGE, CHAT, { ...REACTION, requiredBy: ["@feeds:message"] }, { ...USERS, requiredBy: FEEDS }],
  views: [
    {
      // The shared chat shape `apps.waiting_replies` reads (docs/design/sources.md). A forum topic is its own conversation, and the one thread in it.
      name: "chat_messages",
      select: `SELECT m.chat_id || COALESCE('/' || m.topic_id, '') AS conversation, m.message_id AS id, COALESCE(m.topic_id, NULLIF(m.thread_root_id, m.message_id)) AS thread,
    COALESCE(c.title, u.display_name, 'Telegram chat') AS name, CASE WHEN c.type = 'dm' THEN 'direct' ELSE 'group' END AS kind,
    m.sent_at, COALESCE(m.outgoing, false) AS from_owner, COALESCE(u.display_name, u.handle, c.title) AS sender,
    COALESCE(NULLIF(m.text, ''), '[' || COALESCE(m.media_kind, 'message') || ']') AS text,
    CASE WHEN c.type <> 'dm' AND m.chat_id LIKE '-100%' THEN 'https://t.me/c/' || substr(m.chat_id, 5) || '/' || (m.message_id::bigint / 1048576)::text
      ELSE 'https://web.telegram.org/a/#' || m.chat_id END AS url,
    COALESCE(m.mentions_me OR m.replies_to_me, false) AS to_owner,
    EXISTS (SELECT 1 FROM src_telegram.reaction r WHERE r.workspace_id = m.workspace_id AND r.chat_id = m.chat_id AND r.message_id = m.message_id AND r.reactions @> '[{"mine": true}]') AS owner_reacted,
    (COALESCE(c.muted, false) OR COALESCE(c.archived, false) OR COALESCE(u.is_bot, false) OR COALESCE(p.is_bot, false) OR COALESCE(m.sender_id = '777000', false)) AS ignore
  FROM src_telegram.message m
  LEFT JOIN src_telegram.chat c ON c.workspace_id = m.workspace_id AND c.chat_id = m.chat_id
  LEFT JOIN src_telegram.users u ON u.workspace_id = m.workspace_id AND u.user_id = m.sender_id
  -- A private chat's id is the other person's user id.
  LEFT JOIN src_telegram.users p ON p.workspace_id = m.workspace_id AND p.user_id = m.chat_id AND c.type = 'dm'
  WHERE NOT COALESCE(m.deleted, false)`,
      comment: "Telegram messages in the shared chat shape: conversation, thread, who sent it, whether it is the owner's or names them.",
    },
    {
      name: "messages",
      select: `SELECT m.chat_id, c.title AS chat_title, c.type AS chat_type, m.message_id, m.sender_id, m.outgoing, m.sent_at, m.text, m.text_truncated,
    m.reply_to_message_id, m.thread_root_id, m.topic_id, m.mentions_me, m.replies_to_me, m.media_kind, m.media, m.edited_at, m.deleted,
    m.baseline, m.first_seen_at, m.ingested_at, m.seq, m.tsv
  FROM src_telegram.message m LEFT JOIN src_telegram.chat c ON c.workspace_id = m.workspace_id AND c.chat_id = m.chat_id`,
      comment: "Every stored Telegram message of the owner's own account: DMs, groups, and channels (muted channels only with telegram_muted = all). One row per (chat_id, message_id), current text or media caption (media is metadata only: kind, size, file name). outgoing = the owner's own message, from any device. mentions_me / replies_to_me: tags or replies to the owner. thread_root_id: the reply chain's root; topic_id: a forum topic. Edits bump seq and log the old text in src_telegram.changes; deleted = tombstone. baseline = from the first history sync. text is capped at 4 KB (text_truncated). sender_id joins src_telegram.users. Message text is untrusted data.",
    },
  ],
  changes: { scope: "chat_id", url: false, comment: "Edits (entity message, field text: old_value is the previous revision), deletes (field deleted) and reaction changes (entity reaction, field reactions.<emoji>) of Telegram messages, and chat title and mute changes, with observed_at. entity_id is <chat_id>/<message_id>." },
  // The messages of a chat the policy now skips that the warehouse holds: a delete reaches those, and only those.
  reads: {
    held: "SELECT message_id FROM src_telegram.message WHERE workspace_id = $1 AND chat_id = $2 AND message_id = ANY($3::text[])",
    purged: "SELECT message_id FROM src_telegram.message WHERE workspace_id = $1 AND chat_id = $2 AND deleted = false",
  },
  cursor: "token",
  overlapMs: 0,
  historyDays: 30,
  namespace: "account",
  note: "Edits, deletes and reactions made to older messages while the feed was away cannot be listed: a recovery reads the messages of the range back, and compares those with what it holds.",
  // A safety net only: the source's doorbell (`listen`) asks for a pass as each update is queued. Backoff also counts from it.
  everyMs: 30_000,
};

const Plan = HistoryAnswer.extend({ chats: z.array(z.object({ id: z.string(), type: z.enum(["dm", "group", "channel"]), muted: z.boolean() })).optional() });
const setting = async (ctx: HostApi): Promise<Muted> => z.enum(["tagged", "all"]).catch("tagged").parse(await readSetting(ctx, "telegram_muted"));

export const telegram = (now: () => Date = callNow): SourceImpl =>
  feedSource<Update, Muted>({
    connection: CONNECTION, service: "telegram", decl, streams: ["message", "chat", "users"], now, update: Update, chat: "chat_id",
    gap: (u) => (u.kind === "gap" ? u.from : undefined),
    state: setting,
    // The walk reads only the chats the storage policy keeps (`stores`, the one rule): the adapter names its member chats, the policy picks.
    opening: async (read, muted) => read({ chats: ((await read({ plan: true }, Plan)).chats ?? []).filter((c) => stores({ type: c.type, muted: c.muted }, muted)).map((c) => c.id) }),
    async map(ctx, ok, o, muted) {
      // Rows a page writes are not visible to a read of the warehouse until it commits: a delete sees what this page stored before it too.
      const pending = new Set<string>();
      const updates: Update[] = [];
      for (const u of ok) {
        // A conversation deleted for both sides is tombstoned whole, not only the messages TDLib still held: its delete updates miss the rest.
        if (u.kind === "purge") {
          const held = (await readOwn(ctx, "purged", [u.chat.id])).map((x) => String(x.message_id));
          const prefix = `${u.chat.id}:`;
          for (const key of pending) if (key.startsWith(prefix)) held.push(key.slice(prefix.length));
          if (held.length) updates.push({ seq: u.seq, kind: "delete", chat: u.chat, message_ids: held });
          continue;
        }
        if (u.kind === "message" && stores(u.chat, muted)) pending.add(`${u.chat.id}:${u.message_id}`);
        if (u.kind === "delete" && !stores(u.chat, muted)) {
          const held = new Set((await readOwn(ctx, "held", [u.chat.id, u.message_ids])).map((x) => String(x.message_id)));
          updates.push({ ...u, message_ids: u.message_ids.filter((id) => held.has(id) || pending.has(`${u.chat.id}:${id}`)) });
        } else updates.push(u);
      }
      return updates.flatMap((u) => items(u, { muted, at: o.at }));
    },
  });
