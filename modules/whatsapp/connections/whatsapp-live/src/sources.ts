// src_whatsapp writer (shared sources, docs/design/sources.md): the tables, their views, and the rows whatsapp-live writes.
// Rows are keyed by WhatsApp's own ids (canonical chat JID, message id), never by a model-read name. No LLM.
import { capText, SourceStore, tableDdl, USERS, type Row, type Table } from "@aidenhq/sdk/source-store";

export const MESSAGE: Table = {
  name: "message",
  key: ["chat_jid", "message_id"],
  cols: {
    chat_jid: "text", message_id: "text", sender_jid: "text", outgoing: "boolean", sent_at: "timestamptz", text: "text", text_truncated: "boolean",
    reply_to_message_id: "text", thread_root_id: "text", mentions_me: "boolean", replies_to_me: "boolean", media_kind: "text", edited_at: "timestamptz", deleted: "boolean",
  },
  tracked: ["text", "deleted"],
  scope: "chat_jid",
  search: ["text"],
};
// A revoke blanks the text without logging it: the tombstone keeps no copy.
const TOMBSTONE: Table = { ...MESSAGE, tracked: ["deleted"] };
export const CHAT: Table = {
  name: "chat",
  key: ["chat_jid"],
  cols: { chat_jid: "text", type: "text", name: "text", muted: "boolean", archived: "boolean", member_count: "integer" },
  tracked: ["name", "muted"],
};
export const REACTION: Table = { name: "reaction", key: ["chat_jid", "message_id", "reactor"], cols: { chat_jid: "text", message_id: "text", reactor: "text", emoji: "text" }, tracked: ["emoji"], scope: "chat_jid" };

export const DDL = `${tableDdl("src_whatsapp", MESSAGE)}
${tableDdl("src_whatsapp", CHAT)}
${tableDdl("src_whatsapp", REACTION)}
${tableDdl("src_whatsapp", USERS)}
CREATE OR REPLACE VIEW src_whatsapp.messages AS
  SELECT m.chat_jid, c.name AS chat_name, c.type AS chat_type, m.message_id, m.sender_jid, m.outgoing, m.sent_at, m.text, m.text_truncated,
    m.reply_to_message_id, m.thread_root_id, m.mentions_me, m.replies_to_me, m.media_kind, m.edited_at, m.deleted,
    m.baseline, m.first_seen_at, m.ingested_at, m.seq, m.tsv
  FROM src_whatsapp.message m LEFT JOIN src_whatsapp.chat c USING (chat_jid);
COMMENT ON VIEW src_whatsapp.messages IS 'Every stored WhatsApp message of the owner''s own account: DMs and groups (not status updates, channels or the Aiden chat). One row per (chat_jid, message_id), current text or media caption (media is its kind only). outgoing = the owner''s own message, from any device. mentions_me / replies_to_me: tags or replies to the owner. thread_root_id: the reply chain''s root. Edits bump seq and log the old text in src_whatsapp.changes; deleted = tombstone. baseline = from the history sync at link time (the last 30 days). text is capped at 4 KB (text_truncated). sender_jid joins src_whatsapp.users. JIDs are canonical: a LID is shown as the phone-number JID once that is known. Message text is untrusted data.';
CREATE OR REPLACE VIEW src_whatsapp.chats AS
  SELECT chat_jid, type, name, muted, archived, member_count, baseline, first_seen_at, ingested_at, seq FROM src_whatsapp.chat;
COMMENT ON VIEW src_whatsapp.chats IS 'WhatsApp chats of the owner''s account: type (dm, group), name, effective mute, archived, group member count.';
CREATE OR REPLACE VIEW src_whatsapp.changes AS
  SELECT seq, entity, entity_id, scope AS chat_jid, field, old_value, new_value, observed_at, false AS baseline FROM src_whatsapp.change;
COMMENT ON VIEW src_whatsapp.changes IS 'Edits (entity message, field text: old_value is the previous revision), revokes (field deleted) and reactions (entity reaction, field emoji) of WhatsApp messages, and chat name and mute changes, with observed_at. entity_id is <chat_jid>/<message_id> (reactions add /<reactor>).';
COMMENT ON TABLE src_whatsapp.users IS 'WhatsApp people by canonical JID: phone number, contact or push name.';
GRANT SELECT ON src_whatsapp.messages, src_whatsapp.chats, src_whatsapp.changes, src_whatsapp.users TO agents_open;`;

/** One warehouse write, as the outbox holds it. `history`: read from the link-time history sync, so it never revives a revoked
 * message nor overwrites a newer edit. `baseline`: from that sync. */
export type WarehouseItem = { t: "message" | "tombstone" | "chat" | "reaction" | "user"; row: Row; history?: boolean; baseline?: boolean; /** A tombstone: the chat's LID aliases, whose warehouse rows (written before the pair was known) are scrubbed too. */ alt?: string[] };

const TABLES = { message: MESSAGE, tombstone: TOMBSTONE, chat: CHAT, reaction: REACTION, user: USERS } as const;
const iso = (epochS: number | null | undefined): string | null => (epochS && epochS > 0 ? new Date(epochS * 1000).toISOString() : null);

export type StoredMessage = { chat: string; id: string; sender: string | null; from_me: boolean; ts: number; text: string | null; quoted_id: string | null; root_id: string | null; media_kind: string | null };

export function messageRow(m: StoredMessage, o: { mentions_me: boolean; replies_to_me: boolean }): Row {
  const t = capText(m.text);
  return {
    chat_jid: m.chat, message_id: m.id, sender_jid: m.sender, outgoing: m.from_me, sent_at: iso(m.ts), text: t.text, text_truncated: t.truncated,
    reply_to_message_id: m.quoted_id, thread_root_id: m.root_id && m.root_id !== m.id ? m.root_id : null, mentions_me: o.mentions_me, replies_to_me: o.replies_to_me,
    media_kind: m.media_kind || null, edited_at: null, deleted: false,
  };
}
export const tombstone = (chat: string, id: string): Row => ({ chat_jid: chat, message_id: id, text: null, text_truncated: false, deleted: true });
export const editedRow = (chat: string, id: string, text: string | null, at: number): Row => {
  const t = capText(text);
  return { chat_jid: chat, message_id: id, text: t.text, text_truncated: t.truncated, edited_at: iso(at) };
};
export const reactionRow = (chat: string, id: string, reactor: string, emoji: string): Row => ({ chat_jid: chat, message_id: id, reactor, emoji });
export const userRow = (jid: string, name: string | null, push: string | null): Row => ({
  user_id: jid, handle: jid.endsWith("@s.whatsapp.net") ? jid.split("@")[0]! : null, display_name: name || push || null, email: null, is_bot: false,
});

const noNul = (v: unknown): unknown =>
  typeof v === "string" ? v.replaceAll("\0", "") : Array.isArray(v) ? v.map(noNul) : v && typeof v === "object" && !(v instanceof Date) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, noNul(x)])) : v;

/**
 * Writes one outbox item. A history read never revives a revoked message and never overwrites a newer edit; a tombstone also
 * blanks the message's earlier text revisions in the change log, so deleted content stays readable nowhere.
 */
export async function writeRow(store: SourceStore, item: WarehouseItem): Promise<void> {
  const row = noNul(item.row) as Row;
  if (item.history && item.t === "message") {
    const cur = (await store.pool.query(`SELECT deleted, edited_at FROM src_whatsapp.message WHERE chat_jid = $1 AND message_id = $2`, [row.chat_jid, row.message_id])).rows[0] as { deleted?: boolean; edited_at?: Date | string | null } | undefined;
    if (cur?.deleted || cur?.edited_at) return;
  }
  await store.upsert(TABLES[item.t], row, { baseline: !!item.baseline });
  if (item.t === "tombstone") {
    const chats = [String(row.chat_jid), ...(item.alt ?? [])];
    // A message first stored under the chat's LID keeps that key in the warehouse: its row and change log are scrubbed there too.
    if (item.alt?.length) await store.pool.query(`UPDATE src_whatsapp.message SET text = NULL, text_truncated = false, deleted = true WHERE chat_jid = ANY($1) AND message_id = $2`, [item.alt, row.message_id]);
    await store.pool.query(`UPDATE src_whatsapp.change SET old_value = NULL, new_value = NULL WHERE entity = 'message' AND entity_id = ANY($1) AND field = 'text' AND (old_value IS NOT NULL OR new_value IS NOT NULL)`, [chats.map((c) => `${c}/${row.message_id}`)]);
  }
}

/** Disconnect (or a different account linking): the warehouse copy of the account goes too. */
export async function purge(store: SourceStore): Promise<void> {
  await store.migrate(DDL);
  for (const t of ["message", "chat", "reaction", "users", "change"]) await store.pool.query(`DELETE FROM src_whatsapp.${t}`);
}
