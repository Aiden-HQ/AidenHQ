// Ingest: every kept wa event commits, in one SQLite transaction, its warehouse rows, its kernel event (or its Aiden-chat delivery) and the dedupe guard into a local outbox; the caller (wa.ts) acks the event to WhatsApp only after this returns, so WhatsApp redelivers anything lost in a crash.
// Three drains empty the outbox into idempotent sinks (keyed warehouse upserts, the kernel's log in batches by event id, the owner-message and decide routes' keys), so a crash never loses or double-fires a message. Nothing marks anything read: wa has no call for it.
import type { Logger } from "pino";
import { drainLoop } from "@aidenhq/sdk/event-send";
import { outbox } from "@aidenhq/sdk/outbox";
import { classify, dropped, kindOf, memberIds, stripDevice, storesChat, type Aliases, type Excluded, type Me, type Msg } from "./filter.js";
import type { Kernel, SourceEvent } from "./kernel.js";
import { messageRow, reactionRow, userRow, tombstone, editedRow, DDL, writeRow, type StoredMessage, type WarehouseItem } from "./sources.js";
import { SourceStore, type Row } from "@aidenhq/sdk/source-store";
import type { Store } from "./store.js";
import type { WaClient, WaEvent } from "./wa.js";

export type Settings = { exclude: Excluded; backfillDays: number };
export type Inbound = (m: Msg, aiden: string) => void;

// A Postgres data or constraint error (SQLSTATE class 22/23, a string): a timeout's DOMException carries the number 23 and must retry.
const permanent = (e: unknown) => { const code = (e as { code?: unknown })?.code; return typeof code === "string" && /^2[23]/.test(code); };
const secs = (ts: number) => (ts > 1e12 ? Math.floor(ts / 1000) : ts);
const DAY = 86_400;

export interface Ingest {
  /** True when `e` was a live message this module kept (a new one, not an excluded chat's or a repeat). */
  handle(e: WaEvent): Promise<boolean>;
  markAgentSend(chat: string, id: string): void;
  startDrains(o: { warehouse: SourceStore | undefined; kernel: Kernel; owner: (payload: any) => Promise<void> }): void;
  drain(o: { warehouse: SourceStore | undefined; kernel: Pick<Kernel, "events">; owner?: (payload: any) => Promise<void> }): Promise<void>;
  historyLine(): string | undefined;
  stop(): void;
}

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
    chatJids: db.prepare(`SELECT jid FROM chat`),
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

  type Target = "warehouse" | "kernel" | "owner";
  const box = { warehouse: outbox(db, "warehouse", now), kernel: outbox(db, "kernel", now), owner: outbox(db, "owner", now) };
  const loops: { stop(): void; kick(): void }[] = [];
  const kicks: Partial<Record<Target, () => void>> = {};
  const written = new Map<string, string>();
  const fetching = new Set<string>();
  let stopped = false;
  let progress: unknown;

  const owner = (): Set<string> => {
    const me = o.me();
    return new Set([me?.jid, me?.lid].filter((j): j is string => !!j).flatMap((j) => [canon(j), stripDevice(j)]));
  };
  const push = (target: Target, payload: unknown) => {
    box[target].push(payload);
    kicks[target]?.();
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
        if (!history) push("kernel", { connection: "whatsapp_account", resource: chat, id: `${chat}:${d.revoke_target}:deleted`, kind: "message", object: `${chat}:${d.revoke_target}`, deleted: true } satisfies SourceEvent);
        return true;
      });
    }
    if (d.is_edit && d.edit_target) {
      if (!isIngested(chat, d.edit_target)) return false;
      const text = d.text ?? null;
      return store.tx(() => {
        // A stale edit, or one to a revoked message, changes nothing here and must not reach the warehouse either.
        if (!q.edit.run(text, d.ts, chat, d.edit_target!, d.ts).changes) return false;
        pushRow({ t: "message", row: editedRow(chat, d.edit_target!, text, d.ts) });
        // Its revision is the edit's own timestamp: a redelivered edit is the same event, a later one another.
        const shown = text ?? "";
        if (!history) push("kernel", { connection: "whatsapp_account", resource: chat, id: `${chat}:${d.edit_target}:edit:${d.ts}`, kind: "message", object: `${chat}:${d.edit_target}`, revision: String(d.ts), text: shown.slice(0, 2000), ...(shown.length > 2000 ? { truncated: true } : {}) } satisfies SourceEvent);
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
      if (verdict.event && !history) {
        const shown = text ?? `[${stored.media_kind ?? "message"}]`;
        const thread = quoted ? root : undefined;
        const e: SourceEvent = {
          connection: "whatsapp_account", resource: chat, id: `${chat}:${d.id}`, kind: "message", author: sender,
          text: shown.slice(0, 2000), ...(shown.length > 2000 ? { truncated: true } : {}),
          from_owner: d.from_me && !d.forwarded, labels: verdict.labels,
          data: { chat_type: kind, ...(chatRow(chat).name ? { resource_name: String(chatRow(chat).name).slice(0, 120) } : {}), mentions_me: verdict.mentions_me, replies_to_me: verdict.replies_to_me, outgoing: d.from_me && !d.forwarded, ...(thread ? { thread } : {}) },
        };
        push("kernel", e);
      }
      return true;
    });
    if (kept && kind === "group") fetchGroup(chat);
    return kept;
  }

  function changeRow(chat: string, id: string, item: WarehouseItem): boolean {
    if (!isIngested(chat, id)) return false;
    store.tx(() => pushRow(item));
    return true;
  }

  function process(e: WaEvent): boolean | void {
    const d = e.data ?? {};
    switch (e.event) {
      case "message":
        // as: wa's message event carries a Msg (wa/events.go)
        return ingestOne(d as Msg, false);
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

  /** A pass over `target`, one row at a time: a row Postgres rejects for good is set aside so the rows behind it still land; anything else retries. Stopped, it ends the pass with the row kept. */
  const each = (target: "warehouse" | "owner", deliver: (p: any) => Promise<void>) =>
    box[target].each(
      async (p) => {
        if (stopped) throw new Error("stopped");
        await deliver(p);
      },
      permanent,
      (seq, err) => log.error({ target, seq, err: String((err as Error).message ?? err).slice(0, 300) }, "outbox row rejected for good; set aside"),
    );
  /** The kernel target, in batches: a row leaves only when the kernel answered for its event (a refusal sets it aside, reported). */
  const eventsPass = (kernel: Pick<Kernel, "events">) => {
    const scopeNow = () => (q.chatJids.all() as { jid: string }[]).map((r) => r.jid).filter((jid) => storesChat(jid, settings.exclude, canon));
    // The batch is read inside `pass`, after the scope was stated: a post whose scope has moved on since is not sent (it waits for the next pass, under the new scope).
    let stated = "";
    const pass = box.kernel.events((body) => (scopeNow().sort().join("\n") === stated ? kernel.events.post(body) : Promise.reject(new Error("the chat scope changed"))), (x) => log.error({ id: x.id, why: x.why.slice(0, 200) }, "the kernel's log refused an event; set aside"));
    return async () => {
      // The chats stored and not excluded now are the scope the owner approved; each batch goes only under a scope the kernel holds, stated afresh first (a chat that arrived meanwhile is in it).
      if (stopped) return { sent: 0, left: box.kernel.left() };
      const scope = scopeNow();
      stated = [...scope].sort().join("\n");
      const held = await kernel.events.scope(scope);
      if (stopped) return { sent: 0, left: box.kernel.left() };
      if (!held) {
        const left = box.kernel.left();
        if (left) log.warn({ target: "kernel", left }, "the kernel did not take the chat scope yet; events wait");
        return { sent: 0, left };
      }
      const r = await pass();
      // drainLoop backs off quietly on a pass that moved nothing: say why events are waiting.
      if (!r.sent && r.left) log.warn({ target: "kernel", left: r.left }, "the kernel did not take the events yet; retrying");
      return r;
    };
  };
  const toWarehouse = (wh: SourceStore) => async (item: WarehouseItem) => {
    await wh.migrate(DDL);
    await writeRow(wh, item);
  };
  /** One-shot: passes until the target is empty or a pass moves nothing. */
  const drainOnce = async (pass: () => Promise<{ sent: number; left: number }>) => {
    for (let r = await pass(); r.left > 0 && r.sent > 0; r = await pass());
  };
  function loop(target: Target, pass: () => Promise<{ sent: number; left: number; retryAfterMs?: number }>) {
    const l = drainLoop(pass, { idleMs: 1000, log: (m, f) => void (stopped || log.warn({ target, ...f }, "outbox delivery failed; retrying")) });
    kicks[target] = l.kick;
    loops.push(l);
  }

  return {
    async handle(e) {
      return process(e) === true;
    },
    markAgentSend: (c, i) => markAgentSend(store, c, i),
    startDrains({ warehouse, kernel, owner: deliverOwner }) {
      let wh = warehouse;
      // Without a warehouse its rows wait (drainLoop's backoff, up to a minute) and the sink is looked up again.
      loop("warehouse", async () => {
        wh ??= SourceStore.fromEnv("whatsapp");
        return wh ? each("warehouse", toWarehouse(wh))() : { sent: 0, left: box.warehouse.left() };
      });
      loop("kernel", eventsPass(kernel));
      loop("owner", each("owner", deliverOwner));
    },
    async drain({ warehouse, kernel, owner: deliverOwner }) {
      if (warehouse) await drainOnce(each("warehouse", toWarehouse(warehouse)));
      await drainOnce(eventsPass(kernel));
      if (deliverOwner) await drainOnce(each("owner", deliverOwner));
    },
    historyLine: () => (typeof progress === "number" ? `syncing, ${Math.round(progress)}%` : progress === undefined ? undefined : "synced"),
    stop() {
      stopped = true;
      for (const l of loops) l.stop();
    },
  };
}
