// The adapter's session store, kept current from wa's events: every kept message, edit, revoke, chat and contact change commits in one
// SQLite transaction, and the caller (wa.ts) acks the event to WhatsApp only after this returns, so WhatsApp redelivers anything lost in a
// crash. This is only what the read tools and the send checks need; turning events into the warehouse and the kernel's event log is the
// source's: each change also queues a normalized update for it in the same transaction.
import { createHash } from "node:crypto";
import { chatKeys, dropped, kindOf, settleAliases, stripDevice, storesChat, type Aliases, type Excluded, type Me, type Msg } from "./filter.js";
import type { Store } from "./store.js";
import type { Chat, Update } from "./updates.js";
import type { WaClient, WaEvent } from "./wa.js";

const DAY = 86_400;
const secs = (ts: number) => (ts > 1e12 ? Math.floor(ts / 1000) : ts);

export function createEvents(o: { store: Store; feed: { push(update: Update): void }; aliases: Aliases; excluded: Excluded; me: () => Me | undefined; wa: () => WaClient | undefined; backfillDays?: number; now?: () => number; log: { warn(f: object, m: string): void } }) {
  const { store, aliases, excluded } = o;
  const { canon } = aliases;
  const { feed } = o;
  const db = store.db;
  const now = o.now ?? Date.now;
  const q = {
    msg: db.prepare(`INSERT OR IGNORE INTO message (chat, id, sender, from_me, ts, text, quoted_id, media_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
    edit: db.prepare(`UPDATE message SET text = ?, edited_at = ? WHERE chat = ? AND id = ? AND deleted = 0 AND (edited_at IS NULL OR edited_at <= ?)`),
    tombstone: db.prepare(`INSERT OR IGNORE INTO message (chat, id, ts, deleted) VALUES (?, ?, ?, 1)`),
    revoke: db.prepare(`UPDATE message SET text = NULL, update_body = NULL, deleted = 1 WHERE chat = ? AND id = ?`),
    base: db.prepare(`SELECT deleted, key, update_body FROM message WHERE chat = ? AND id = ?`),
    editSeen: db.prepare(`INSERT OR IGNORE INTO edit_seen (id) VALUES (?)`),
    pend: db.prepare(`INSERT INTO pending_edit (chat, id, ts, text) VALUES (?, ?, ?, ?) ON CONFLICT (chat, id) DO UPDATE SET ts = excluded.ts, text = excluded.text WHERE excluded.ts >= pending_edit.ts`),
    pending: db.prepare(`SELECT ts, text FROM pending_edit WHERE chat = ? AND id = ?`),
    unpend: db.prepare(`DELETE FROM pending_edit WHERE chat = ? AND id = ?`),
    setText: db.prepare(`UPDATE message SET update_body = ? WHERE chat = ? AND id = ?`),
    hasName: db.prepare(`SELECT name FROM chat WHERE jid = ?`),
    chat: db.prepare(`SELECT name, kind, muted_until, archived, member_count FROM chat WHERE jid = ?`),
    contact: db.prepare(`SELECT name, push_name FROM contact WHERE jid = ?`),
    parent: db.prepare(`SELECT from_me, quoted_id, sender FROM message WHERE chat = ? AND id = ?`),
    upChat: db.prepare(`INSERT INTO chat (jid, name, kind) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET name = COALESCE(excluded.name, chat.name)`),
    setMute: db.prepare(`INSERT INTO chat (jid, kind, muted_until) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET muted_until = excluded.muted_until`),
    setArchive: db.prepare(`INSERT INTO chat (jid, kind, archived) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET archived = excluded.archived`),
    setMembers: db.prepare(`INSERT INTO chat (jid, kind, member_count) VALUES (?, 'group', ?) ON CONFLICT (jid) DO UPDATE SET member_count = excluded.member_count`),
    setName: db.prepare(`UPDATE chat SET name = ? WHERE jid = ?`),
    upContact: db.prepare(`INSERT INTO contact (jid, name, push_name) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET name = COALESCE(excluded.name, contact.name), push_name = COALESCE(excluded.push_name, contact.push_name)`),
  };
  const fetching = new Set<string>();
  const keys = chatKeys(store, aliases);
  settleAliases(store, aliases);
  const setBody = db.prepare(`UPDATE message SET update_body = ?, key = ? WHERE chat = ? AND id = ?`);
  const ownerLine = db.prepare(`INSERT OR IGNORE INTO owner_line (id, body) VALUES (?, ?)`);

  // The link's session: a gap marker names what it could not prove (from the last moment it was alive: a dropped link still answers the feed, so
  // core's own coverage cannot say where the silence began), and the vendor's redelivery of what queued while it was down is complete once its
  // offline sync is done. The last is memory: every start is a new session.
  let synced: string | undefined;
  let syncs = 0;
  let lastAlive = 0;
  const alive = (): string | null => {
    const at = Number(store.getKv("alive_at"));
    return at > 0 ? new Date(at).toISOString() : null;
  };
  const touch = () => {
    if (now() - lastAlive < 60_000) return;
    lastAlive = now();
    store.setKv("alive_at", String(lastAlive));
  };
  const gap = () => feed.push({ kind: "gap", from: alive() });

  /** A chat as the source needs it: its name (a DM's is the contact's), and whether it is muted now. */
  function facts(jid: string): Chat {
    const c = q.chat.get(jid) as { name: string | null; kind: string; muted_until: number; archived: number; member_count: number | null } | undefined; // as: the columns selected
    const k = kindOf(jid) === "dm" ? (q.contact.get(jid) as { name: string | null; push_name: string | null } | undefined) : undefined; // as: the columns selected
    const muted = !!c && (c.muted_until === -1 || c.muted_until > now() / 1000);
    return { jid, key: keys.of(jid), type: kindOf(jid), name: c?.name ?? k?.name ?? k?.push_name ?? null, muted, archived: !!c?.archived, member_count: c?.member_count ?? null };
  }
  /** A chat as it was keyed when the message under it was queued: a later edit, revoke or reaction names the row the message made, even if two pins have merged since. */
  const factsOf = (jid: string, id: string): Chat => {
    const f = facts(jid);
    const k = (q.base.get(jid, id) as { key: string | null } | undefined)?.key; // as: the columns selected
    return k ? { ...f, key: k } : f;
  };
  const contactName = (jid: string | null) => {
    const k = jid ? (q.contact.get(jid) as { name: string | null; push_name: string | null } | undefined) : undefined; // as: the columns selected
    return k?.name || k?.push_name || null;
  };
  const chatUpdate = (jid: string) => feed.push({ kind: "chat", chat: facts(jid) });
  const userUpdate = (jid: string) => {
    const k = q.contact.get(jid) as { name: string | null; push_name: string | null } | undefined; // as: the columns selected
    feed.push({ kind: "user", jid, name: k?.name ?? null, push_name: k?.push_name ?? null });
  };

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
          chatUpdate(jid);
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
        // Queued updates too, under the address they were queued under (a LID, before its pair with this number was known).
        for (const j of [jid, ...aliases.lidsOf(jid)]) db.prepare(`DELETE FROM updates WHERE json_extract(body, '$.chat.jid') = ?`).run(j);
      }
    });

  type Kept = { id: string; sender: string | null; from_me: boolean; ts: number; text: string | null; quoted: string | null; media_kind: string | null; mentions: string[]; forwarded: boolean };
  /** A stored message as an update, inside the transaction that stored it. */
  function queue(chat: string, m: Kept, history: boolean, agentSent: boolean): void {
    // The reply chain's root: the quoted message's own quoted message, and so on up to a message that quotes none.
    let root = m.quoted;
    for (let n = 0; root && n < 50; n++) {
      const up = (q.parent.get(chat, root) as { quoted_id: string | null } | undefined)?.quoted_id; // as: the columns selected
      if (!up) break;
      root = up;
    }
    const me = o.me();
    const owner = new Set([me?.jid, me?.lid].filter((j): j is string => !!j).flatMap((j) => [canon(j), stripDevice(j)]));
    const parent = m.quoted === null ? undefined : (q.parent.get(chat, m.quoted) as { from_me: number; sender: string | null } | undefined); // as: the columns selected
    const update: Update = {
      kind: "message", chat: facts(chat), message_id: m.id, at: new Date(m.ts * 1000).toISOString(), sender: m.sender, sender_name: contactName(m.sender), outgoing: m.from_me, from_owner: m.from_me && !m.forwarded, text: m.text, media_kind: m.media_kind,
      reply_to_message_id: m.quoted, thread_root_id: root, mentions_me: m.mentions.some((j) => owner.has(canon(j))),
      replies_to_me: m.quoted !== null && parent?.from_me === 1, mentions: [...new Set(m.mentions.map(canon))].filter((j) => !owner.has(j)),
      reply_to_sender: parent && parent.from_me === 0 && parent.sender ? parent.sender : null, history, agent_sent: agentSent, // as: the columns selected
    };
    feed.push(update);
    // Kept as queued, so a replay carries the message's original routing and provenance.
    setBody.run(JSON.stringify(update), update.kind === "message" ? update.chat.key : null, chat, m.id);
  }

  /** A message revoked, by anyone: a tombstone, so it never shows even if it lands later, and the feed's revoke when it was stored. */
  function revoke(chat: string, id: string, ts: number): boolean {
    return store.tx(() => {
      q.tombstone.run(chat, id, secs(ts));
      q.unpend.run(chat, id); // a held edit's text goes with the message
      const had = Number(q.revoke.run(chat, id).changes) > 0;
      if (had) feed.push(revoked(chat, id));
      return had;
    });
  }

  /** An edit of a stored message: the stored row takes the latest (the later arrival on a tie), the edit is queued named by its time and text, and the retained body follows. */
  function applyEdit(chat: string, id: string, text: string | null, ts: number): boolean {
    const base = q.base.get(chat, id) as { deleted: number; update_body: string | null } | undefined; // as: the columns selected
    if (!base || base.deleted) return false;
    const changed = Number(q.edit.run(text, ts, chat, id, ts).changes) > 0;
    feed.push({ kind: "edit", chat: factsOf(chat, id), message_id: id, text, at: new Date(secs(ts) * 1000).toISOString(), ...(changed ? {} : { stale: true as const }), revision: `${secs(ts)}:${createHash("sha256").update(text ?? "").digest("hex").slice(0, 8)}` });
    if (changed && base.update_body) q.setText.run(JSON.stringify({ ...JSON.parse(base.update_body), text }), chat, id);
    return changed;
  }

  /**
   * The owner's own line in their Aiden group, once and live: a notice the adapter sent there (and its echo), a reaction, an edit, a
   * revoke, a line with no text or history are not. It is no row and no chat message: the source turns it into the owner's message
   * to Aiden.
   */
  function ownerMessage(d: Msg, chat: string, history: boolean): boolean {
    // A forwarded line is someone else's words, never the owner's instruction.
    if (history || d.reaction || d.is_revoke || d.is_edit || !d.from_me || d.forwarded) return false;
    const text = typeof d.text === "string" ? d.text.trim() : "";
    if (!text) return false;
    // Each text the adapter sends into the group records its id, and keeps it: its echo (and any redelivery of it) comes back as a
    // message the owner's own account wrote.
    if (store.getKv(`notice:${d.id}`)) return false;
    // Seen and queued together, so a crash between them loses neither the dedupe nor the message.
    return store.tx(() => {
      if (store.getKv(`owner:${d.id}`)) return false;
      store.setKv(`owner:${d.id}`, "1");
      const line: Update = { kind: "owner_message", chat, message_id: d.id, at: new Date(secs(d.ts) * 1000).toISOString(), text, reply_to_message_id: d.quoted_id || null };
      feed.push(line);
      ownerLine.run(d.id, JSON.stringify(line));
      return true;
    });
  }

  function message(d: Msg, history = false): boolean {
    if (dropped(stripDevice(d.chat)) || !d.id) return false;
    aliases.learn(d.chat, d.chat_alt);
    aliases.learn(d.sender, d.sender_alt);
    purgeExcluded();
    const chat = canon(d.chat);
    if (!storesChat(chat, excluded, canon)) return false;
    // The owner-only group the notices go to is the channel's, never the source's: what the owner writes there is their message to Aiden.
    if (chat === store.getKv("aiden_chat")) return ownerMessage(d, chat, history);
    if (d.reaction) {
      const { target, emoji } = d.reaction;
      // Kept as observed, even before its target is stored: the row is written whenever the message turns up.
      store.tx(() => feed.push({ kind: "reaction", chat: factsOf(chat, target), message_id: target, reactor: canon(d.sender), emoji, from_me: d.from_me }));
      return false;
    }
    // A revoke that arrives before its message (history is still coming) leaves a tombstone, so the message never shows once it lands.
    if (d.is_revoke && d.revoke_target) return revoke(chat, d.revoke_target, d.ts);
    if (d.is_edit && d.edit_target) {
      return store.tx(() => {
        if (!Number(q.editSeen.run(d.id).changes)) return false; // a redelivery
        // Before its message is stored an edit waits for it, so the row it makes is never a partial one.
        if (!q.base.get(chat, d.edit_target!)) {
          q.pend.run(chat, d.edit_target!, d.ts, d.text ?? null);
          return false;
        }
        return applyEdit(chat, d.edit_target!, d.text ?? null, d.ts);
      });
    }
    const text = typeof d.text === "string" && d.text !== "" ? d.text : null;
    const sender = d.from_me && o.me()?.jid ? canon(o.me()!.jid) : canon(d.sender);
    const kind = kindOf(chat);
    const quoted = d.quoted_id || null;
    const kept = store.tx(() => {
      if (!q.msg.run(chat, d.id, sender, d.from_me ? 1 : 0, secs(d.ts), text, quoted, d.media_kind || null).changes) return false;
      q.upChat.run(chat, null, kind);
      queue(chat, { id: d.id, sender, from_me: d.from_me, ts: secs(d.ts), text, quoted, media_kind: d.media_kind || null, mentions: d.mentions ?? [], forwarded: !!d.forwarded }, history, store.sends.take(chat, d.id));
      // An edit that came first follows its message in the same transaction, so a crash between them strands neither.
      const p = q.pending.get(chat, d.id) as { ts: number; text: string | null } | undefined; // as: the columns selected
      if (p) {
        q.unpend.run(chat, d.id);
        applyEdit(chat, d.id, p.text, p.ts);
      }
      return true;
    });
    if (kept && kind === "group") fetchGroup(chat);
    return kept;
  }

  /** An agent's own send, which the sender has just stored: queued once (its echo then finds it stored), as a row and never an event. */
  const sent = (chat: string, m: { id: string; sender: string | null; ts: number; text: string | null; quoted: string | null }) =>
    store.tx(() => queue(chat, { ...m, from_me: true, media_kind: null, mentions: [], forwarded: false }, false, true));

  /** Applies one event; the return value is whether a live message was kept. */
  function handle(e: WaEvent): boolean {
    const d = e.data ?? {};
    if (e.event !== "disconnected" && e.event !== "connected" && e.event !== "paired") touch();
    switch (e.event) {
      case "paired":
      case "connected":
        synced = undefined;
        gap();
        lastAlive = 0;
        touch();
        return false;
      case "disconnected":
        synced = undefined;
        gap();
        return false;
      case "offline_sync":
        if (d.done === true) synced = `${now()}:${++syncs}`;
        return false;
      case "message":
        return message(d as Msg); // as: wa's message event carries a Msg (wa/events.go)
      case "history": {
        const floor = now() / 1000 - (o.backfillDays ?? 30) * DAY;
        for (const m of (Array.isArray(d.messages) ? d.messages : []) as Msg[]) if (secs(m.ts) >= floor) message(m, true); // as: wa's history event carries Msgs
        return false;
      }
      case "mute":
      case "archive": {
        const chat = canon(String(d.chat));
        if (dropped(chat) || !storesChat(chat, excluded, canon)) return false;
        store.tx(() => {
          if (e.event === "mute") q.setMute.run(chat, kindOf(chat), Number(d.until) || 0);
          else q.setArchive.run(chat, kindOf(chat), d.on ? 1 : 0);
          chatUpdate(chat);
        });
        return false;
      }
      case "contact":
      case "push_name": {
        const jid = canon(String(d.jid));
        const name = d.name;
        if (dropped(jid) || !storesChat(jid, excluded, canon) || typeof name !== "string") return false;
        store.tx(() => {
          q.upContact.run(jid, e.event === "contact" ? name : null, e.event === "push_name" ? name : null);
          userUpdate(jid);
          if (q.hasName.get(jid)) chatUpdate(jid);
        });
        return false;
      }
      case "group_members": {
        const chat = canon(String(d.jid));
        if (dropped(chat) || !storesChat(chat, excluded, canon)) return false;
        store.tx(() => {
          q.setMembers.run(chat, Array.isArray(d.members) ? d.members.length : 0);
          chatUpdate(chat);
        });
        return false;
      }
    }
    return false;
  }
  /** A revoked message as an update, under every address its chat went by: what a replay of a deleted message announces. */
  const revoked = (chat: string, id: string): Update => {
    const at = factsOf(chat, id);
    return { kind: "revoke", chat: at, message_id: id, lids: [...new Set([...aliases.lidsOf(chat), ...keys.addresses(at.key), ...(at.key === chat ? [] : [chat])])].filter((j) => j !== at.key) };
  };
  return Object.assign(handle, { sent, revoked, revoke, edited: (chat: string, id: string, text: string | null, ts: number) => store.tx(() => applyEdit(chat, id, text, ts)), /** Names the session's completed offline sync, or none while it is not done. */ synced: () => synced });
}
