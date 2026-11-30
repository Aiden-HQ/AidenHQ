// Ingest: every kept wa event commits, in one SQLite transaction, its warehouse rows, its kernel event (a new message, a history
// one, an edit, a delete; or its Aiden-chat delivery) and the dedupe guard into a local outbox; the caller (wa.ts) acknowledges the event to WhatsApp only after this
// returns, so WhatsApp redelivers anything lost in a crash. Three drains then empty the outbox into idempotent sinks (keyed
// warehouse upserts, the kernel's log in batches by event id, the owner-message and decide routes' keys), so a crash never loses or double-fires a message.
// Nothing here marks anything read: wa has no call for it.
import type { Logger } from "pino";
import { sendEvents } from "./aidenhq-sdk/event-send.js";
import { classify, dropped, kindOf, memberIds, stripDevice, storesChat, type Aliases, type Excluded, type Me, type Msg } from "./filter.js";
import type { Kernel, SourceEvent } from "./kernel.js";
import { messageRow, reactionRow, userRow, tombstone, editedRow, DDL, writeRow, type StoredMessage, type WarehouseItem } from "./sources.js";
import { SourceStore, type Row } from "@aidenhq/sdk/source-store";
import type { Store } from "./store.js";
import type { WaClient, WaEvent } from "./wa.js";

export type Settings = { exclude: Excluded; backfillDays: number };
/** The Aiden chat's door into ingest: inside the message's transaction, queue what it means (channel.ts). */
export type Inbound = (m: Msg, aiden: string) => void;

/** A Postgres data (22xxx) or integrity-constraint (23xxx) error: the same row fails the same way every time. */
const permanent = (e: unknown) => /^2[23]/.test(String((e as { code?: unknown })?.code ?? ""));
const secs = (ts: number) => (ts > 1e12 ? Math.floor(ts / 1000) : ts);
const DAY = 86_400;

export interface Ingest {
  /** Sequential: one event at a time (wa.ts also serialises). Rejects when the event could not be committed. */
  handle(e: WaEvent): Promise<void>;
  markAgentSend(chat: string, id: string): void;
  startDrains(o: { warehouse: SourceStore | undefined; kernel: Kernel; owner: (payload: any) => Promise<void> }): void;
  /** Delivers everything queued, then returns; throws on the first failed delivery (it stays queued). */
  drain(o: { warehouse: SourceStore | undefined; kernel: Pick<Kernel, "events">; owner?: (payload: any) => Promise<void> }): Promise<void>;
  /** The history sync's state, for the setup card. */
  historyLine(): string | undefined;
  stop(): void;
}

/** Recorded before any send: a plain store write, usable before any Ingest exists. */
export function markAgentSend(store: Store, chat: string, id: string): void {
  store.db.prepare(`INSERT OR IGNORE INTO agent_sent (chat, id) VALUES (?, ?)`).run(chat, id);
}

export function createIngest(o: {
  wa: () => WaClient | undefined;
  store: Store;
  aliases: Aliases;
  me: () => Me | undefined;
  settings: Settings;
  inbound: Inbound;
  log: Pick<Logger, "info" | "warn" | "error">;
  now?: () => number;
}): Ingest {
  const { store, settings, log, aliases } = o;
  const { canon } = aliases;
  const now = o.now ?? Date.now;
  const db = store.db;
  const q = {
    ingested: db.prepare(`SELECT outgoing FROM ingested WHERE chat = ? AND id = ?`),
    ingest: db.prepare(`INSERT OR IGNORE INTO ingested (chat, id, outgoing) VALUES (?, ?, ?)`),
    msg: db.prepare(`INSERT OR IGNORE INTO message (chat, id, sender, from_me, ts, text, quoted_id, root_id, media_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getMsg: db.prepare(`SELECT root_id, text FROM message WHERE chat = ? AND id = ?`),
    edit: db.prepare(`UPDATE message SET text = ?, edited_at = ? WHERE chat = ? AND id = ? AND deleted = 0 AND (edited_at IS NULL OR edited_at < ?)`),
    revoke: db.prepare(`UPDATE message SET text = NULL, deleted = 1 WHERE chat = ? AND id = ?`),
    outbox: db.prepare(`INSERT INTO outbox (target, payload, created_at) VALUES (?, ?, ?)`),
    next: db.prepare(`SELECT seq, payload FROM outbox WHERE target = ? AND dead = 0 ORDER BY seq LIMIT 100`),
    nextEvents: db.prepare(`SELECT seq, payload FROM outbox WHERE target = 'kernel' AND dead = 0 ORDER BY seq LIMIT 500`),
    chatJids: db.prepare(`SELECT jid FROM chat`),
    done: db.prepare(`DELETE FROM outbox WHERE seq = ?`),
    dead: db.prepare(`UPDATE outbox SET dead = 1 WHERE seq = ?`),
    agentSent: db.prepare(`SELECT 1 FROM agent_sent WHERE chat = ? AND id = ?`),
    // An agent's send whose echo raced a crash comes back as a plain outgoing message: its text, in that chat, within the
    // hour, from an executor record still sending or unknown, keeps it from firing an event (a stored row either way).
    agentWrite: db.prepare(`SELECT 1 FROM writes WHERE chat = ? AND body = ? AND at > ? AND state IN ('sending', 'unknown') LIMIT 1`),
    summoned: db.prepare(`SELECT 1 FROM summoned_chats WHERE chat = ? AND until > ?`),
    chat: db.prepare(`SELECT * FROM chat WHERE jid = ?`),
    upChat: db.prepare(`INSERT INTO chat (jid, name, kind) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET name = COALESCE(excluded.name, chat.name)`),
    setMute: db.prepare(`INSERT INTO chat (jid, kind, muted_until) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET muted_until = excluded.muted_until`),
    setArchive: db.prepare(`INSERT INTO chat (jid, kind, archived) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET archived = excluded.archived`),
    setMembers: db.prepare(`INSERT INTO chat (jid, kind, member_count) VALUES (?, 'group', ?) ON CONFLICT (jid) DO UPDATE SET member_count = excluded.member_count`),
    setName: db.prepare(`UPDATE chat SET name = ? WHERE jid = ?`),
    contact: db.prepare(`SELECT name, push_name FROM contact WHERE jid = ?`),
    upContact: db.prepare(`INSERT INTO contact (jid, name, push_name) VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE SET name = COALESCE(excluded.name, contact.name), push_name = COALESCE(excluded.push_name, contact.push_name)`),
  };

  /** The last row written per chat / user, so repeats queue nothing. */
  const written = new Map<string, string>();
  const timers = new Set<NodeJS.Timeout>();
  const wakers = new Set<() => void>();
  const fetching = new Set<string>();
  let stopped = false;
  let progress: unknown;

  const owner = (): Set<string> => {
    const me = o.me();
    return new Set([me?.jid, me?.lid].filter((j): j is string => !!j).flatMap((j) => [canon(j), stripDevice(j)]));
  };
  const push = (target: "warehouse" | "kernel" | "owner", payload: unknown) => {
    q.outbox.run(target, JSON.stringify(payload), now());
    for (const w of wakers) w();
    wakers.clear();
  };
  const pushRow = (item: WarehouseItem, dedupe?: string) => {
    if (dedupe) {
      const json = JSON.stringify(item.row);
      if (written.get(dedupe) === json) return;
      written.set(dedupe, json);
    }
    push("warehouse", item);
  };
  const isIngested = (c: string, m: string) => q.ingested.get(c, m) as { outgoing: number } | undefined;
  const muted = (c: { muted_until?: number } | undefined) => !!c && (c.muted_until === -1 || (c.muted_until ?? 0) > now() / 1000);
  const chatRow = (jid: string): Row => {
    const c = q.chat.get(jid) as { name: string | null; kind: string; muted_until: number; archived: number; member_count: number | null } | undefined;
    const dm = kindOf(jid) === "dm" ? (q.contact.get(jid) as { name: string | null; push_name: string | null } | undefined) : undefined;
    return { chat_jid: jid, type: kindOf(jid), name: c?.name ?? dm?.name ?? dm?.push_name ?? null, muted: muted(c), archived: !!c?.archived, member_count: c?.member_count ?? null };
  };
  const writeChat = (jid: string) => {
    if (storesChat(jid, settings.exclude, canon)) pushRow({ t: "chat", row: chatRow(jid) }, `chat:${jid}`);
  };

  /** A group's name and size, read once from WhatsApp the first time the group is seen. */
  function fetchGroup(jid: string): void {
    const wa = o.wa();
    if (!wa || fetching.has(jid) || (q.chat.get(jid) as { name?: string } | undefined)?.name) return;
    fetching.add(jid);
    void wa.call<{ name?: string; members?: unknown[] }>("group_info", { jid })
      .then((r) => {
        store.tx(() => {
          if (typeof r.name === "string") q.setName.run(r.name, jid);
          if (Array.isArray(r.members)) q.setMembers.run(jid, r.members.length);
          writeChat(jid);
        });
      })
      .catch((err) => log.warn({ err: String(err).slice(0, 200) }, "group info unread"))
      .finally(() => void fetching.delete(jid));
  }

  /** One message through the filter and, when kept, into the outbox, exactly once. */
  function ingestOne(d: Msg, history: boolean): boolean {
    if (dropped(stripDevice(d.chat)) || !d.id) return false;
    aliases.learn(d.chat, d.chat_alt);
    aliases.learn(d.sender, d.sender_alt);
    const chat = canon(d.chat);
    const aiden = store.getKv("aiden_chat");
    if (aiden && chat === aiden) {
      // The chat with Aiden is not a source: what the owner writes there is a channel message (channel.ts).
      if (history || d.is_edit || d.is_revoke || d.reaction) return false;
      return store.tx(() => {
        if (!q.ingest.run(chat, d.id, d.from_me ? 1 : 0).changes) return false;
        o.inbound(d, aiden);
        return true;
      });
    }
    if (!storesChat(chat, settings.exclude, canon)) return false;
    if (d.reaction) return changeRow(chat, d.reaction.target, { t: "reaction", row: reactionRow(chat, d.reaction.target, canon(d.sender), d.reaction.emoji) });
    if (d.is_revoke && d.revoke_target) {
      if (!isIngested(chat, d.revoke_target)) return false;
      return store.tx(() => {
        q.revoke.run(chat, d.revoke_target!);
        pushRow({ t: "tombstone", row: tombstone(chat, d.revoke_target!), alt: aliases.lidsOf(chat) });
        push("kernel", { connection: "whatsapp_account", resource: chat, id: `${chat}:${d.revoke_target}:deleted`, kind: "message", object: `${chat}:${d.revoke_target}`, deleted: true } satisfies SourceEvent);
        return true;
      });
    }
    if (d.is_edit && d.edit_target) {
      if (!isIngested(chat, d.edit_target)) return false;
      const text = d.text ?? null;
      return store.tx(() => {
        // A stale edit, or one to a revoked message, changes nothing here and must not reach the warehouse either.
        if (!q.edit.run(text, d.ts, chat, d.edit_target, d.ts).changes) return false;
        pushRow({ t: "message", row: editedRow(chat, d.edit_target!, text, d.ts) });
        // Its revision is the edit's own timestamp: a redelivered edit is the same event, a later one another.
        const shown = text ?? "";
        push("kernel", { connection: "whatsapp_account", resource: chat, id: `${chat}:${d.edit_target}:edit:${d.ts}`, kind: "message", object: `${chat}:${d.edit_target}`, revision: String(d.ts), text: shown.slice(0, 2000), ...(shown.length > 2000 ? { truncated: true } : {}) } satisfies SourceEvent);
        return true;
      });
    }
    if (isIngested(chat, d.id)) return false;

    const ts = secs(d.ts);
    const kind = kindOf(chat);
    const c = q.chat.get(chat) as { muted_until: number } | undefined;
    const text = typeof d.text === "string" && d.text !== "" ? d.text : null;
    const byAgent = !!q.agentSent.get(chat, d.id) || (d.from_me && !!text && !!q.agentWrite.get(chat, text, now() - 3_600_000));
    const own = owner();
    const verdict = classify({ ...d, chat }, {
      chat: { jid: chat, kind, muted: muted(c) }, owner: own, excluded: settings.exclude, canon,
      isOwnMessage: (ch, id) => isIngested(ch, id)?.outgoing === 1,
      agentSent: byAgent, summoned: !!q.summoned.get(chat, now()),
    });
    if (!verdict.store) return false;
    const quoted = d.quoted_id || null;
    const root = quoted ? ((q.getMsg.get(chat, quoted) as { root_id: string | null } | undefined)?.root_id ?? quoted) : d.id;
    const sender = d.from_me ? (o.me()?.jid ? canon(o.me()!.jid) : canon(d.sender)) : canon(d.sender);
    const stored: StoredMessage = { chat, id: d.id, sender, from_me: d.from_me, ts, text, quoted_id: quoted, root_id: root, media_kind: d.media_kind || null };
    const kept = store.tx(() => {
      if (!q.ingest.run(chat, d.id, d.from_me ? 1 : 0).changes) return false;
      q.msg.run(chat, d.id, sender, d.from_me ? 1 : 0, ts, text, quoted, root, stored.media_kind);
      q.upChat.run(chat, null, kind);
      pushRow({ t: "chat", row: chatRow(chat) }, `chat:${chat}`);
      pushRow({ t: "message", row: messageRow(stored, verdict), ...(history ? { history: true, baseline: true } : {}) });
      if (!d.from_me) {
        const k = q.contact.get(sender) as { name: string | null; push_name: string | null } | undefined;
        pushRow({ t: "user", row: userRow(sender, k?.name ?? null, k?.push_name ?? null) }, `user:${sender}`);
      }
      if (verdict.event) {
        const shown = text ?? `[${stored.media_kind ?? "message"}]`;
        const thread = quoted ? root : undefined;
        const e: SourceEvent = {
          connection: "whatsapp_account", resource: chat, id: `${chat}:${d.id}`, kind: "message", author: sender,
          text: shown.slice(0, 2000), ...(shown.length > 2000 ? { truncated: true } : {}),
          from_owner: d.from_me && !d.forwarded, labels: verdict.labels,
          data: { chat_type: kind, ...(chatRow(chat).name ? { resource_name: String(chatRow(chat).name).slice(0, 120) } : {}), mentions_me: verdict.mentions_me, replies_to_me: verdict.replies_to_me, outgoing: d.from_me && !d.forwarded, ...(thread ? { thread } : {}), ...(history ? { backfill: true } : {}) },
        };
        push("kernel", e);
      }
      return true;
    });
    if (kept && kind === "group") fetchGroup(chat);
    return kept;
  }

  /** A change to a message we hold that is no event (a reaction): its row only. */
  function changeRow(chat: string, id: string, item: WarehouseItem): boolean {
    if (!isIngested(chat, id)) return false;
    store.tx(() => pushRow(item));
    return true;
  }

  function process(e: WaEvent): void {
    const d = e.data ?? {};
    switch (e.event) {
      case "message":
        ingestOne(d as Msg, false);
        return;
      case "history": {
        const floor = now() / 1000 - settings.backfillDays * DAY;
        for (const m of (Array.isArray(d.messages) ? d.messages : []) as Msg[]) if (secs(m.ts) >= floor) ingestOne(m, true);
        if (d.progress !== undefined) progress = d.progress;
        return;
      }
      case "mute": {
        const chat = canon(String(d.chat));
        if (dropped(chat) || !storesChat(chat, settings.exclude, canon)) return;
        store.tx(() => (q.setMute.run(chat, kindOf(chat), Number(d.until) || 0), writeChat(chat)));
        return;
      }
      case "archive": {
        const chat = canon(String(d.chat));
        if (dropped(chat) || !storesChat(chat, settings.exclude, canon)) return;
        store.tx(() => (q.setArchive.run(chat, kindOf(chat), d.on ? 1 : 0), writeChat(chat)));
        return;
      }
      case "contact":
      case "push_name": {
        const jid = canon(String(d.jid));
        if (dropped(jid) || !storesChat(jid, settings.exclude, canon) || typeof d.name !== "string") return;
        store.tx(() => {
          q.upContact.run(jid, e.event === "contact" ? d.name : null, e.event === "push_name" ? d.name : null);
          const k = q.contact.get(jid) as { name: string | null; push_name: string | null };
          pushRow({ t: "user", row: userRow(jid, k.name, k.push_name) }, `user:${jid}`);
          if (q.chat.get(jid)) writeChat(jid);
        });
        return;
      }
      case "group_changed": {
        // Membership moved: private delivery to the Aiden chat stops until group_members shows the owner alone again.
        if (canon(String(d.jid)) === store.getKv("aiden_chat")) store.setKv("aiden_suspended", "1");
        return;
      }
      case "group_members": {
        const chat = canon(String(d.jid));
        if (chat !== store.getKv("aiden_chat") && (dropped(chat) || !storesChat(chat, settings.exclude, canon))) return;
        const members: unknown[] = Array.isArray(d.members) ? d.members : [];
        store.tx(() => {
          q.setMembers.run(chat, members.length);
          if (chat === store.getKv("aiden_chat")) store.setKv("aiden_suspended", members.every((m) => memberIds(m).some((j) => owner().has(canon(j)))) ? "" : "1");
          else writeChat(chat);
        });
        return;
      }
    }
  }

  async function drainTarget(target: "warehouse" | "kernel" | "owner", deliver: (p: any) => Promise<void>): Promise<number> {
    let n = 0;
    for (;;) {
      const rows = q.next.all(target) as { seq: number; payload: string }[];
      if (!rows.length || stopped) return n;
      for (const r of rows) {
        if (stopped) return n;
        try {
          await deliver(JSON.parse(r.payload));
        } catch (err) {
          // A row Postgres rejects for good is set aside so the rows behind it still land; anything else retries.
          if (!permanent(err)) throw err;
          log.error({ target, seq: r.seq, err: String((err as Error).message ?? err).slice(0, 300) }, "outbox row rejected for good; set aside");
          q.dead.run(r.seq);
          continue;
        }
        q.done.run(r.seq);
        n++;
      }
    }
  }
  /** The kernel target, in batches: a row leaves only when the kernel answered for its event (a refusal sets it aside, reported). */
  async function drainKernel(kernel: Pick<Kernel, "events">): Promise<number> {
    // The chats stored and not excluded now are the scope the owner approved; stated when it changes, tried again on the next pass when it failed.
    let n = 0;
    for (;;) {
      // Each batch goes only under a scope the kernel holds, stated afresh first (a chat that arrived meanwhile is in it).
      if (!(await kernel.events.scope((q.chatJids.all() as { jid: string }[]).map((r) => r.jid).filter((jid) => storesChat(jid, settings.exclude, canon))))) return n;
      const rows = q.nextEvents.all() as { seq: number; payload: string }[];
      if (!rows.length || stopped) return n;
      const events = rows.map((r) => JSON.parse(r.payload) as SourceEvent);
      const seqs = new Map<string, number[]>();
      rows.forEach((r, i) => seqs.set(events[i]!.id, [...(seqs.get(events[i]!.id) ?? []), r.seq]));
      const r = await sendEvents(kernel.events.post, events);
      for (const id of r.sent) for (const seq of seqs.get(id) ?? []) { q.done.run(seq); n++; }
      for (const x of r.refused) {
        log.error({ id: x.id, why: x.why.slice(0, 200) }, "the kernel's log refused an event; set aside");
        for (const seq of seqs.get(x.id) ?? []) { q.dead.run(seq); n++; }
      }
      if (r.sent.length + r.refused.length < events.length) throw Object.assign(new Error("the kernel did not take the events yet"), { retryAfterMs: r.retryAfterMs });
    }
  }
  const toWarehouse = (wh: SourceStore) => async (item: WarehouseItem) => {
    await wh.migrate(DDL);
    await writeRow(wh, item);
  };

  function loop(target: "warehouse" | "kernel" | "owner", drain: () => (() => Promise<number>) | undefined) {
    let backoff = 1000;
    const sleep = (ms: number, wakeable = false) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(done, ms);
        function done() {
          clearTimeout(t);
          timers.delete(t);
          wakers.delete(done);
          resolve();
        }
        timers.add(t);
        if (wakeable) wakers.add(done);
      });
    void (async () => {
      while (!stopped) {
        const d = drain();
        if (!d) {
          await sleep(60_000);
          continue;
        }
        try {
          const n = await d();
          backoff = 1000;
          if (!n) await sleep(1000, true);
        } catch (err) {
          log.warn({ target, err: String((err as Error).message ?? err).slice(0, 300) }, "outbox delivery failed; retrying");
          await sleep(Math.max(backoff, (err as { retryAfterMs?: number }).retryAfterMs ?? 0));
          backoff = Math.min(backoff * 2, 60_000);
        }
      }
    })();
  }

  return {
    async handle(e) {
      process(e);
    },
    markAgentSend: (c, i) => markAgentSend(store, c, i),
    startDrains({ warehouse, kernel, owner: deliverOwner }) {
      let wh = warehouse;
      loop("warehouse", () => {
        wh ??= SourceStore.fromEnv("whatsapp");
        const sink = wh;
        return sink ? () => drainTarget("warehouse", toWarehouse(sink)) : undefined;
      });
      loop("kernel", () => () => drainKernel(kernel));
      loop("owner", () => () => drainTarget("owner", deliverOwner));
    },
    async drain({ warehouse, kernel, owner: deliverOwner }) {
      if (warehouse) await drainTarget("warehouse", toWarehouse(warehouse));
      await drainKernel(kernel);
      if (deliverOwner) await drainTarget("owner", deliverOwner);
    },
    historyLine: () => (typeof progress === "number" ? `syncing, ${Math.round(progress)}%` : progress === undefined ? undefined : "synced"),
    stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const w of wakers) w();
    },
  };
}
