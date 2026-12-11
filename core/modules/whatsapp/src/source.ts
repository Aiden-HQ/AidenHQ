// src_whatsapp: the owner's own WhatsApp account, read through the adapter's `whatsapp_updates` feed (a token cursor: the last seq the kernel
// committed, which the adapter also takes as the acknowledgement). WhatsApp keeps no server-side history: the last 30 days arrive once, as the
// link-time history sync, through the same queue (marked `history`), and a history read (Day 0, an owed range, a replay) is served from what the adapter
// retained (`whatsapp_history`), each message as it was first queued. Session notices (a halt
// WhatsApp caused) are raised first on every read.
import { callNow, z, type HostApi, feedDoorbell, feedPage, splitFeed, raiseNotices, readOwn, readTool, sourceGap, toolObject, USERS, type Cursor, type Item, type Page, type SourceDecl, type SourceImpl, type Table } from "@aidenhq/core-sdk";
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
  // The adapter's retained messages are the history a read walks (the link-time sync's last 30 days).
  historyDays: 30,
  namespace: "account",
  note: "WhatsApp keeps no server history: a recovery serves what the adapter retained of the range, and what the link was down for is whatever the vendor redelivered when it came back.",
  // A safety net only: the source's doorbell (`listen`) asks for a pass as each update is queued. Backoff also counts from it.
  everyMs: 30_000,
};

const HistoryAnswer = z.object({ updates: z.array(z.unknown()), next_page: z.string().optional(), yield_ms: z.number().int().min(0).optional(), lost: z.array(z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }), why: z.string() })).optional() });

/** One page's items: a chat's row only once per page, as the updates of one chat come in runs. */
async function mapFeed(ctx: HostApi, ok: Update[], o: { at: string; read?: true }): Promise<{ items: Item[] }> {
  const sent = new Map<string, string>();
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
  const out: Item[] = ups.flatMap((u) => items(u, o)).filter((i) => {
    if (i.table !== "chat") return true;
    const row = JSON.stringify(i.row);
    const was = sent.get(String(i.row?.chat_jid));
    sent.set(String(i.row?.chat_jid), row);
    return was !== row;
  });
  return { items: out };
}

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
    // The doorbell: a live pass as soon as the adapter queues an update (the pass reads it through the feed, as every pass does).
    listen: (_at, ctx) => feedDoorbell(ctx, CONNECTION, "whatsapp_wait"),
    async fetch(_at, from, mode, _state, ctx): Promise<Page> {
      if (mode === "history") {
        if (!("until" in from)) throw new Error("a history read names a window");
        const h = HistoryAnswer.parse(toolObject("whatsapp_history", await readTool(ctx, CONNECTION, "whatsapp_history", { since: from.since, until: from.until, ...(from.page === undefined ? {} : { page: from.page }) })));
        const done = h.next_page === undefined;
        // Retained updates carry no queue number: the feed's record shape is kept with a place of zero.
        const feed = splitFeed(h.updates.map((u) => ({ seq: 0, ...(u as object) })), Update, "whatsapp_history"); // as: an update is an object
        return { ...(await mapFeed(ctx, feed.ok, { at: now().toISOString(), read: true })), ...(feed.invalid.length ? { invalid: feed.invalid } : {}), done, ...(done ? {} : { next: { kind: "token", token: "0", page: h.next_page } }), ...(h.yield_ms ? { yieldMs: h.yield_ms } : {}), ...(h.lost?.length ? { lost: h.lost } : {}) };
      }
      if (!("token" in from)) throw new Error("a live walk reads from a token");
      await raiseNotices(ctx, CONNECTION, "whatsapp_notices");
      const f = await feedPage(ctx, CONNECTION, "whatsapp_updates", from.token);
      const feed = splitFeed(f.updates, Update, "whatsapp_updates");
      // The adapter's gap markers: what its link could not prove is owed (core owes from its own coverage, or the earliest `from` named here).
      const gaps = feed.ok.flatMap((u) => (u.kind === "gap" ? [u.from] : []));
      if (gaps.length) await sourceGap(ctx, { ...(gaps.some((f) => f !== null) ? { from: new Date(Math.min(...gaps.flatMap((f) => (f === null ? [] : [Date.parse(f)])))) } : {}) });
      return { ...(await mapFeed(ctx, feed.ok, { at: now().toISOString() })), ...(feed.invalid.length ? { invalid: feed.invalid } : {}), done: !f.full, next: { kind: "token", token: f.next } };
    },
  };
}
