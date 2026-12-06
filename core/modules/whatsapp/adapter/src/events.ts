// The adapter's session store, kept current from wa's events: every kept message, edit, revoke, chat and contact change commits in one
// SQLite transaction, and the caller (wa.ts) acks the event to WhatsApp only after this returns, so WhatsApp redelivers anything lost in a
// crash. This is only what the read tools and the send checks need; turning events into the warehouse and the kernel's event log is the
// source's (phase 4).
import { dropped, kindOf, stripDevice, storesChat, type Aliases, type Excluded, type Me, type Msg } from "./filter.js";
import type { Store } from "./store.js";
import type { WaClient, WaEvent } from "./wa.js";

const DAY = 86_400;
const secs = (ts: number) => (ts > 1e12 ? Math.floor(ts / 1000) : ts);

export function createEvents(o: { store: Store; aliases: Aliases; excluded: Excluded; me: () => Me | undefined; wa: () => WaClient | undefined; backfillDays?: number; now?: () => number; log: { warn(f: object, m: string): void } }) {
  const { store, aliases, excluded } = o;
  const { canon } = aliases;
  const db = store.db;
  const now = o.now ?? Date.now;
  const q = {
    stored: db.prepare(`SELECT 1 FROM message WHERE chat = ? AND id = ?`),
    msg: db.prepare(`INSERT OR IGNORE INTO message (chat, id, sender, from_me, ts, text, quoted_id, media_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    edit: db.prepare(`UPDATE message SET text = ?, edited_at = ? WHERE chat = ? AND id = ? AND deleted = 0 AND (edited_at IS NULL OR edited_at < ?)`),
    tombstone: db.prepare(`INSERT OR IGNORE INTO message (chat, id, ts, deleted) VALUES (?, ?, ?, 1)`),
    revoke: db.prepare(`UPDATE message SET text = NULL, deleted = 1 WHERE chat = ? AND id = ?`),
    hasName: db.prepare(`SELECT name FROM chat WHERE jid = ?`),
    upChat: db.prepare(`INSERT INTO chat (jid, name, kind) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET name = COALESCE(excluded.name, chat.name)`),
    setMute: db.prepare(`INSERT INTO chat (jid, kind, muted_until) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET muted_until = excluded.muted_until`),
    setArchive: db.prepare(`INSERT INTO chat (jid, kind, archived) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET archived = excluded.archived`),
    setMembers: db.prepare(`INSERT INTO chat (jid, kind, member_count) VALUES (?, 'group', ?) ON CONFLICT (jid) DO UPDATE SET member_count = excluded.member_count`),
    setName: db.prepare(`UPDATE chat SET name = ? WHERE jid = ?`),
    upContact: db.prepare(`INSERT INTO contact (jid, name, push_name) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET name = COALESCE(excluded.name, contact.name), push_name = COALESCE(excluded.push_name, contact.push_name)`),
  };
  const fetching = new Set<string>();

  /** A group's name and size, asked of wa once for a group stored without a name. */
  function fetchGroup(jid: string): void {
    const wa = o.wa();
    const named = (q.hasName.get(jid) as { name?: string | null } | undefined)?.name; // as: the row is the table in store.ts
    if (!wa || fetching.has(jid) || named) return;
    fetching.add(jid);
    void wa
      .call<{ name?: string; members?: unknown[] }>("group_info", { jid })
      .then((r) =>
        store.tx(() => {
          if (typeof r.name === "string") q.setName.run(r.name, jid);
          if (Array.isArray(r.members)) q.setMembers.run(jid, r.members.length);
        }),
      )
      .catch((err) => o.log.warn({ err: String(err).slice(0, 200) }, "group info unread"))
      .finally(() => void fetching.delete(jid));
  }

  /** A chat first stored under an unmapped LID moves to its phone JID once the pair is learned: if that is an excluded chat, nothing of it stays readable. */
  const purgeExcluded = () =>
    store.tx(() => {
      for (const { jid } of db.prepare(`SELECT jid FROM chat`).all() as { jid: string }[]) { // as: the column selected
        if (storesChat(jid, excluded, canon)) continue;
        db.prepare(`DELETE FROM message WHERE chat = ?`).run(jid);
        db.prepare(`DELETE FROM chat WHERE jid = ?`).run(jid);
      }
    });

  function message(d: Msg): boolean {
    if (dropped(stripDevice(d.chat)) || !d.id) return false;
    aliases.learn(d.chat, d.chat_alt);
    aliases.learn(d.sender, d.sender_alt);
    purgeExcluded();
    const chat = canon(d.chat);
    if (!storesChat(chat, excluded, canon)) return false;
    if (d.reaction) return false; // reactions are not read here
    // A revoke that arrives before its message (history is still coming) leaves a tombstone, so the message never shows once it lands.
    if (d.is_revoke && d.revoke_target) return store.tx(() => (q.tombstone.run(chat, d.revoke_target!, secs(d.ts)), Number(q.revoke.run(chat, d.revoke_target!).changes) > 0));
    if (d.is_edit && d.edit_target) return store.tx(() => Number(q.edit.run(d.text ?? null, d.ts, chat, d.edit_target!, d.ts).changes) > 0);
    const text = typeof d.text === "string" && d.text !== "" ? d.text : null;
    const sender = d.from_me && o.me()?.jid ? canon(o.me()!.jid) : canon(d.sender);
    const kind = kindOf(chat);
    const kept = store.tx(() => {
      if (!q.msg.run(chat, d.id, sender, d.from_me ? 1 : 0, secs(d.ts), text, d.quoted_id || null, d.media_kind || null).changes) return false;
      q.upChat.run(chat, null, kind);
      return true;
    });
    if (kept && kind === "group") fetchGroup(chat);
    return kept;
  }

  /** Applies one event; the return value is whether a live message was kept. */
  return function handle(e: WaEvent): boolean {
    const d = e.data ?? {};
    switch (e.event) {
      case "message":
        return message(d as Msg); // as: wa's message event carries a Msg (wa/events.go)
      case "history": {
        const floor = now() / 1000 - (o.backfillDays ?? 30) * DAY;
        for (const m of (Array.isArray(d.messages) ? d.messages : []) as Msg[]) if (secs(m.ts) >= floor) message(m); // as: wa's history event carries Msgs
        return false;
      }
      case "mute":
      case "archive": {
        const chat = canon(String(d.chat));
        if (dropped(chat) || !storesChat(chat, excluded, canon)) return false;
        if (e.event === "mute") q.setMute.run(chat, kindOf(chat), Number(d.until) || 0);
        else q.setArchive.run(chat, kindOf(chat), d.on ? 1 : 0);
        return false;
      }
      case "contact":
      case "push_name": {
        const jid = canon(String(d.jid));
        if (dropped(jid) || !storesChat(jid, excluded, canon) || typeof d.name !== "string") return false;
        q.upContact.run(jid, e.event === "contact" ? d.name : null, e.event === "push_name" ? d.name : null);
        return false;
      }
      case "group_members": {
        const chat = canon(String(d.jid));
        if (dropped(chat) || !storesChat(chat, excluded, canon)) return false;
        q.setMembers.run(chat, Array.isArray(d.members) ? d.members.length : 0);
        return false;
      }
    }
    return false;
  };
}
