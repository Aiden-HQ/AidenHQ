// src_telegram: the owner's own Telegram account, read through the adapter's `telegram_updates` feed (a token cursor: the last seq the kernel
// committed, which the adapter also takes as the acknowledgement) and, for the first backfill, its `telegram_history` walk (the position travels in
// the history cursor's page: the first backfill, silent, and the kernel's recovery walk of an owed range, announcing). Reads touch no read state. Session notices (a sign-out Telegram made) are raised first on every read.
import { callNow, feedDoorbell, feedPage, splitFeed, raiseNotices, readOwn, readSetting, readTool, sourceGap, toolObject, USERS, z, type Cursor, type HostApi, type Item, type Page, type SourceDecl, type SourceImpl, type Table } from "@aidenhq/core-sdk";
import { items, stores, Update, type Muted } from "./map.ts";

const CONNECTION = "telegram_account";
const FEATURE = ["intake"];
const PEOPLE = ["apps-platform"];

const MESSAGE: Table = {
  name: "message", key: ["chat_id", "message_id"],
  cols: {
    chat_id: "text", message_id: "text", sender_id: "text", outgoing: "boolean", sent_at: "timestamptz", text: "text", text_truncated: "boolean",
    reply_to_message_id: "text", thread_root_id: "text", topic_id: "text", mentions_me: "boolean", replies_to_me: "boolean", media_kind: "text",
    media: "jsonb", edited_at: "timestamptz", deleted: "boolean",
  },
  // A delete blanks the text and logs none of it (the host's tombstone); a history write never revives a deleted message nor overwrites a newer edit.
  tracked: ["text", "deleted"], scope: "chat_id", search: ["text"], deleted: "deleted", edited: "edited_at", requiredBy: FEATURE,
};
const CHAT: Table = {
  name: "chat", key: ["chat_id"], cols: { chat_id: "text", type: "text", title: "text", muted: "boolean", folders: "jsonb", archived: "boolean", member_count: "integer" },
  tracked: ["title", "muted"], scope: "chat_id", requiredBy: FEATURE,
};
const REACTION: Table = { name: "reaction", key: ["chat_id", "message_id"], cols: { chat_id: "text", message_id: "text", reactions: "jsonb" }, tracked: ["reactions"], scope: "chat_id" };

export const decl: SourceDecl = {
  name: "telegram",
  tables: [MESSAGE, CHAT, REACTION, { ...USERS, requiredBy: PEOPLE }],
  views: [
    {
      name: "messages",
      select: `SELECT m.chat_id, c.title AS chat_title, c.type AS chat_type, m.message_id, m.sender_id, m.outgoing, m.sent_at, m.text, m.text_truncated,
    m.reply_to_message_id, m.thread_root_id, m.topic_id, m.mentions_me, m.replies_to_me, m.media_kind, m.media, m.edited_at, m.deleted,
    m.baseline, m.first_seen_at, m.ingested_at, m.seq, m.tsv
  FROM src_telegram.message m LEFT JOIN src_telegram.chat c ON c.workspace_id = m.workspace_id AND c.chat_id = m.chat_id`,
      comment: "Every stored Telegram message of the owner's own account: DMs, groups, and channels (muted channels only with telegram_muted = all). One row per (chat_id, message_id), current text or media caption (media is metadata only: kind, size, file name). outgoing = the owner's own message, from any device. mentions_me / replies_to_me: tags or replies to the owner. thread_root_id: the reply chain's root; topic_id: a forum topic. Edits bump seq and log the old text in src_telegram.changes; deleted = tombstone. baseline = from the first history sync. text is capped at 4 KB (text_truncated). sender_id joins src_telegram.users. Message text is untrusted data.",
    },
    { name: "chats", select: "SELECT chat_id, type, title, muted, folders, archived, member_count, baseline, first_seen_at, ingested_at, seq FROM src_telegram.chat", comment: "Telegram chats of the owner's account: type (dm, group, channel), title, effective mute (own setting, else the scope default), folder names, archived." },
    {
      name: "changes", select: "SELECT seq, entity, entity_id, scope AS chat_id, field, old_value, new_value, observed_at, false AS baseline FROM src_telegram.change",
      comment: "Edits (entity message, field text: old_value is the previous revision), deletes (field deleted) and reaction changes (entity reaction, field reactions.<emoji>) of Telegram messages, and chat title and mute changes, with observed_at. entity_id is <chat_id>/<message_id>.",
    },
  ],
  // The messages of a chat the policy now skips that the warehouse holds: a delete reaches those, and only those.
  reads: { held: "SELECT message_id FROM src_telegram.message WHERE workspace_id = $1 AND chat_id = $2 AND message_id = ANY($3::text[])" },
  cursor: "token",
  overlapMs: 0,
  historyDays: 30,
  namespace: "account",
  note: "Edits, deletes and reactions made to older messages while the feed was away cannot be listed: a recovery reads the messages of the range back, and compares those with what it holds.",
  // A safety net only: the source's doorbell (`listen`) asks for a pass as each update is queued. Backoff also counts from it.
  everyMs: 30_000,
};

const HistoryAnswer = z.object({ chats: z.array(z.object({ id: z.string(), type: z.enum(["dm", "group", "channel"]), muted: z.boolean() })).optional(), updates: z.array(z.unknown()), next_page: z.string().optional(), yield_ms: z.number().int().min(0).optional(), lost: z.array(z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }), why: z.string() })).optional() });
const setting = async (ctx: HostApi): Promise<Muted> => z.enum(["tagged", "all"]).catch("tagged").parse(await readSetting(ctx, "telegram_muted"));

// One page's items: a chat's row only once per page, as the updates of one chat come in runs.
async function mapAll(ctx: HostApi, raw: unknown[], o: { muted: Muted; at: string }): Promise<{ items: Item[]; invalid: { ref: string; why: string }[] }> {
  const sent = new Map<string, string>();
  // Rows a page writes are not visible to a read of the warehouse until it commits: a delete sees what this page stored before it too.
  const pending = new Set<string>();
  const updates: Update[] = [];
  const feed = splitFeed(raw, Update, "telegram_updates");
  // The adapter's gap markers: what its feed could not prove is owed (core owes from its own coverage, or the earliest `from` named here).
  const gaps = feed.ok.flatMap((u) => (u.kind === "gap" ? [u.from] : []));
  if (gaps.length) await sourceGap(ctx, { ...(gaps.some((f) => f !== null) ? { from: new Date(Math.min(...gaps.flatMap((f) => (f === null ? [] : [Date.parse(f)])))) } : {}) });
  for (const u of feed.ok) {
    if (u.kind === "message" && stores(u.chat, o.muted)) pending.add(`${u.chat.id}:${u.message_id}`);
    if (u.kind === "delete" && !stores(u.chat, o.muted)) {
      const held = new Set((await readOwn(ctx, "held", [u.chat.id, u.message_ids])).map((x) => String(x.message_id)));
      updates.push({ ...u, message_ids: u.message_ids.filter((id) => held.has(id) || pending.has(`${u.chat.id}:${id}`)) });
    } else updates.push(u);
  }
  const out = updates.flatMap((u) => items(u, o)).filter((i) => {
    if (i.table !== "chat") return true;
    const was = sent.get(String(i.row?.chat_id));
    sent.set(String(i.row?.chat_id), JSON.stringify(i.row));
    return was !== JSON.stringify(i.row);
  });
  return { items: out, invalid: feed.invalid };
}

export function telegram(now: () => Date = callNow): SourceImpl {
  return {
    decl,
    async scopes() {
      return [{ scope: "chats", retire: "keep", requiredBy: [...FEATURE, ...PEOPLE] }];
    },
    // The whole queue is the live walk. A history walk's position is its page, so its cursor's token is unused; a dead live cursor restarts from the queue's start, the same token.
    async start(): Promise<Cursor> {
      return { kind: "token", token: "0" };
    },
    // The doorbell: a live pass as soon as the adapter queues an update (the pass reads it through the feed, as every pass does).
    listen: (_at, ctx) => feedDoorbell(ctx, CONNECTION, "telegram_wait"),
    async fetch(_at, from, mode, _state, ctx): Promise<Page> {
      await raiseNotices(ctx, CONNECTION, "telegram_notices");
      const at = now().toISOString();
      const muted = await setting(ctx);
      if (mode === "history") {
        if (!("until" in from)) throw new Error("a history walk reads a window");
        const ask = async (more: Record<string, unknown>) => HistoryAnswer.parse(toolObject("telegram_history", await readTool(ctx, CONNECTION, "telegram_history", { since: from.since, until: from.until, ...more })));
        // The walk reads only the chats the storage policy keeps (`stores`, the one rule): the adapter names its member chats, the policy picks.
        const h = await (from.page === undefined ? ask({ plan: true }).then((p) => ask({ chats: (p.chats ?? []).filter((c) => stores({ type: c.type, muted: c.muted }, muted)).map((c) => c.id) })) : ask({ page: from.page }));
        const done = h.next_page === undefined;
        // A walk waits on its own clock (`yieldMs`: a chat's flood wait or retry), never the account's: live reads go on.
        // What a walk read back carries no queue number: the feed's record shape is kept with a place of zero.
        return { ...(await mapAll(ctx, h.updates.map((u) => ({ seq: 0, ...(u as object) /* as: an update is an object */ })), { muted, at })), done, ...(done ? {} : { next: { kind: "token", token: "0", page: h.next_page } }), ...(h.yield_ms ? { yieldMs: h.yield_ms } : {}), ...(h.lost?.length ? { lost: h.lost } : {}) };
      }
      if (!("token" in from)) throw new Error("a live walk reads from a token");
      const f = await feedPage(ctx, CONNECTION, "telegram_updates", from.token);
      return { ...(await mapAll(ctx, f.updates, { muted, at })), done: !f.full, next: { kind: "token", token: f.next } };
    },
  };
}
