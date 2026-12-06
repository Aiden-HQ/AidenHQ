// Ingest: every kept TDLib update commits, in one SQLite transaction, its warehouse rows, its kernel event (a new message, an edit, a delete; never
// a backfilled one: history is stored, not posted) and the chat's checkpoint into a local outbox; two drains then empty the outbox into
// idempotent sinks (keyed warehouse upserts; the kernel's log, in batches, by event id), so a crash never loses or double-fires a message. TDLib recovers its own update gaps; on top of that each chat
// keeps a durable checkpoint (Aria's lesson: GramJS's catchUp was a stub), reconciled from history on start, on reconnect and
// on TDLib's gap signals. Nothing here marks anything read (td.ts refuses those calls).
import { createHash } from "node:crypto";
import type { Logger } from "pino";
import { chatKind, classify, formatted, isMuted, ownerAuthored, SCOPE_TD, scopeOf, storesChat, type ChatKind, type Scope, type ScopeSettings } from "./filter.js";
import { drainLoop, type kernelEvents } from "@aidenhq/sdk/event-send";
import { outbox } from "@aidenhq/sdk/outbox";
import { fullContent } from "./rich.js";
import { contentRow, DDL, editedRow, messageRow, reactionRow, senderId, tombstone, userRow, writeRow, type WarehouseItem } from "./sources.js";
import { SourceStore, type Row } from "@aidenhq/sdk/source-store";
import type { Store } from "./store.js";
import { TdError, type Me, type TdClient, type TdUpdate } from "./td.js";
import type * as Td from "./tdlib-types.js";

/** The kernel's event log with the module's own token (telegram_token). */
type KernelEvents = Pick<ReturnType<typeof kernelEvents>, "post" | "scope">;

export type SourceEvent = {
  connection: "telegram_account";
  resource: string;
  id: string;
  kind: "message";
  author?: string;
  text?: string;
  truncated?: boolean;
  bot?: boolean;
  /** The message this event is about (the message itself by default); an edit or a delete is a new event about it. */
  object?: string;
  revision?: string;
  deleted?: true;
  /** The message is the owner's own (TDLib's outgoing flag, never its text). The kernel honours it only from a connector with role kernel.attest-owner. */
  from_owner?: boolean;
  labels?: string[];
  /** No `thread`: a Telegram chat is one conversation for summons. A reply chain's root or forum topic is data.thread. */
  data?: Record<string, string | number | boolean | null>;
};

export type Settings = { muted: "tagged" | "all"; exclude: Set<number>; backfillDays: number };

/** kv key of the edit-occurrence counter: one for the account, never cleared (ids may only grow), so a disconnect never reuses one. */
const EDIT_SEQ = "edit_seq";

/** What ingest keeps of a chat: TDLib's chat object, kept current from its updates. */
type ChatState = { id: number; kind: ChatKind; title: string; notif: Td.chatNotificationSettings; lists: Td.ChatList[]; last?: { id: number; date: number } };

/** live: an update; reconcile: a missed live message read from history (fires its event); backfill: old history (rows only, no event). */
type Mode = "live" | "reconcile" | "backfill";

export interface Ingest {
  handle(u: TdUpdate): Promise<void>;
  reconcile(chatIds?: number[]): Promise<void>;
  markAgentSend(chatId: number, tempId: number, writeId: string): void;
  startDrains(o: { warehouse: SourceStore | undefined; kernel: { events: KernelEvents } }): void;
  drain(o: { warehouse: SourceStore | undefined; kernel: { events: KernelEvents } }): Promise<void>;
  liveBusy(): boolean;
  idle(): Promise<void>;
  chat(id: number): Promise<ChatState>;
  stores(c: ChatState): Promise<boolean>;
  ingestHistory(msgs: Td.message[]): Promise<number>;
  seed(c: ChatState): number;
  stop(): void;
}

export function markAgentSend(store: Store, chatId: number, tempId: number, writeId: string): void {
  store.db.prepare(`INSERT OR REPLACE INTO agent_pending (chat_id, temp_message_id, write_id) VALUES (?, ?, ?)`).run(chatId, tempId, writeId);
}

const permanent = (e: unknown) => /^2[23]/.test(String((e as { code?: unknown })?.code ?? ""));
const transient = (e: unknown) => !(e instanceof TdError) || e.code === 429 || e.code >= 500 || e.retryAfterS !== undefined;
const RETRY_MS = 30_000;
const STRIKES = 3;
/** TDLib's answer for a chat the owner is no longer in (left, removed, banned, or never joined): nothing there to recover. */
const noAccess = (e: unknown) => e instanceof TdError && e.code === 400 && /can't access the chat|chat not found/i.test(e.message);

/** The updates `process` maps to a kept message, edit, delete or reaction: the only ones the cutover's ingress tap copies. */
const CAPTURED = new Set(["updateNewMessage", "updateMessageSendSucceeded", "updateMessageContent", "updateMessageEdited", "updateDeleteMessages", "updateMessageInteractionInfo"]);

/** `capture`: the cutover's ingress tap (ingress-capture.ts), handed each mapped update once it is committed. Never awaited. */
export function createIngest(o: { td: TdClient; store: Store; me: () => Me | undefined; settings: Settings; log: Pick<Logger, "info" | "warn" | "error">; now?: () => number; capture?: (u: TdUpdate) => void }): Ingest {
  const { td, store, settings, log } = o;
  const now = o.now ?? Date.now;
  const db = store.db;
  const q = {
    ingested: db.prepare(`SELECT outgoing FROM ingested WHERE chat_id = ? AND message_id = ?`),
    ingest: db.prepare(`INSERT OR IGNORE INTO ingested (chat_id, message_id, outgoing) VALUES (?, ?, ?)`),
    root: db.prepare(`SELECT root_id FROM msg_root WHERE chat_id = ? AND message_id = ?`),
    setRoot: db.prepare(`INSERT OR IGNORE INTO msg_root (chat_id, message_id, root_id) VALUES (?, ?, ?)`),
    cp: db.prepare(`SELECT last_message_id AS id FROM checkpoint WHERE chat_id = ?`),
    cps: db.prepare(`SELECT chat_id AS id FROM checkpoint`),
    seedCp: db.prepare(`INSERT OR IGNORE INTO checkpoint (chat_id, last_message_id) VALUES (?, ?)`),
    dropCp: db.prepare(`DELETE FROM checkpoint WHERE chat_id = ?`),
    advanceCp: db.prepare(`INSERT INTO checkpoint (chat_id, last_message_id) VALUES (?, ?) ON CONFLICT (chat_id) DO UPDATE SET last_message_id = max(last_message_id, excluded.last_message_id)`),
    edit: db.prepare(`SELECT occurrence, digest FROM message_edits WHERE chat_id = ? AND message_id = ?`),
    setEdit: db.prepare(`INSERT INTO message_edits (chat_id, message_id, occurrence, digest) VALUES (?, ?, ?, ?)
      ON CONFLICT (chat_id, message_id) DO UPDATE SET occurrence = excluded.occurrence, digest = excluded.digest`),
    pending: db.prepare(`SELECT write_id FROM agent_pending WHERE chat_id = ? AND temp_message_id = ?`),
    pendingDone: db.prepare(`UPDATE agent_pending SET final_message_id = ? WHERE chat_id = ? AND temp_message_id = ?`),
    pendingFailed: db.prepare(`UPDATE agent_pending SET error = ? WHERE chat_id = ? AND temp_message_id = ?`),
    agentSent: db.prepare(`SELECT 1 FROM agent_sent WHERE chat_id = ? AND message_id = ?`),
    setAgentSent: db.prepare(`INSERT OR IGNORE INTO agent_sent (chat_id, message_id) VALUES (?, ?)`),
    // An agent's send whose success update a crash lost comes back as a plain outgoing message: its text, in that chat, within
    // the hour, from an executor record still sending or unknown, keeps it from firing an event (a stored row either way).
    summoned: db.prepare(`SELECT 1 FROM summoned_chats WHERE chat_id = ? AND until > ?`),
    agentWrite: db.prepare(`SELECT 1 FROM writes WHERE chat_id = ? AND body = ? AND at > ? AND state IN ('sending', 'unknown') LIMIT 1`),
  };

  const chats = new Map<number, ChatState>();
  const scopes: Partial<ScopeSettings> = {};
  const bots = new Map<number, boolean>();
  const folders = new Map<number, string>();
  const written = new Map<string, string>();
  /** Chats awaiting reconcile: live messages don't move their checkpoint, so it stays a durable low-water mark. Every chat
   * with a checkpoint waits for the start reconcile. */
  const frozen = new Set<number>((q.cps.all() as { id: number }[]).map((r) => r.id));
  const strikes = new Map<number, number>();
  const running = new Map<number, Promise<void>>();
  const timers = new Set<NodeJS.Timeout>();
  const box = { warehouse: outbox(db, "warehouse", now), kernel: outbox(db, "kernel", now) };
  const drains: ReturnType<typeof drainLoop>[] = [];
  let chain = Promise.resolve();
  let busy = 0;
  let stopped = false;
  let me: Me | undefined;
  let connection: string | undefined;

  const isIngested = (c: number, m: number) => q.ingested.get(c, m) as { outgoing: number } | undefined;
  /** A mapped update as far as it touches messages this module stores (a delete batch narrowed to those), else undefined. */
  const kept = (u: TdUpdate): TdUpdate | undefined => {
    // as: the mapped updates' ids, read only where TDLib's types put them (tdlib-types.ts)
    const x = u as unknown as { message?: { chat_id?: unknown; id?: unknown }; chat_id?: unknown; message_id?: unknown; message_ids?: unknown[]; is_permanent?: boolean; from_cache?: boolean };
    const chat = x.message?.chat_id ?? x.chat_id;
    if (typeof chat !== "number" || settings.exclude.has(chat)) return undefined;
    const stored = (id: unknown) => typeof id === "number" && Boolean(isIngested(chat, id));
    if (u._ !== "updateDeleteMessages") return stored(x.message?.id ?? x.message_id) ? u : undefined;
    // A delete batch as `process` applied it: permanent, not from the cache, and only the stored messages' ids.
    const ids = x.is_permanent && !x.from_cache ? (x.message_ids ?? []).filter(stored) : [];
    return ids.length ? { ...u, message_ids: ids } : undefined;
  };
  const checkpoint = (c: number) => (q.cp.get(c) as { id: number } | undefined)?.id;
  const push = (target: "warehouse" | "kernel", payload: unknown) => {
    box[target].push(payload);
    for (const d of drains) d.kick();
  };
  const pushRow = (item: WarehouseItem, dedupe?: string) => {
    if (dedupe) {
      const json = JSON.stringify(item.row);
      if (written.get(dedupe) === json) return;
      written.set(dedupe, json);
    }
    push("warehouse", item);
  };

  async function meNow(): Promise<Me> {
    const m = o.me() ?? me;
    if (m) return m;
    const u = await td.invoke<Td.user>({ _: "getMe" });
    return (me = { user_id: u.id, usernames: u.usernames?.active_usernames ?? [], name: [u.first_name, u.last_name].filter(Boolean).join(" ") });
  }

  async function scopeMute(s: Scope): Promise<number> {
    if (scopes[s] === undefined) {
      try {
        scopes[s] = (await td.invoke<Td.scopeNotificationSettings>({ _: "getScopeNotificationSettings", scope: { _: SCOPE_TD[s] } })).mute_for;
      } catch (err) {
        log.warn({ err: String(err).slice(0, 200), scope: s }, "scope notification settings unread; treated as unmuted");
        return 0;
      }
    }
    return scopes[s]!;
  }

  const fromTd = (c: Td.chat): ChatState => ({
    id: c.id, kind: chatKind(c.type), title: c.title, notif: c.notification_settings, lists: [...(c.chat_lists ?? [])],
    ...(c.last_message ? { last: { id: c.last_message.id, date: c.last_message.date } } : {}),
  });

  async function chatOf(id: number): Promise<ChatState> {
    const have = chats.get(id);
    if (have) return have;
    const c = fromTd(await td.invoke<Td.chat>({ _: "getChat", chat_id: id }));
    chats.set(id, c);
    return c;
  }

  async function view(c: ChatState) {
    const muted = isMuted(c.notif, c.notif.use_default_mute_for ? await scopeMute(scopeOf(c.kind)) : 0);
    return { id: c.id, type: c.kind, muted };
  }
  const stores = async (c: ChatState) => storesChat(await view(c), settings.muted, settings.exclude);
  /** In one of the owner's chat lists. TDLib also loads chats the owner is not in (a forward's origin, a link preview): those get no checkpoint and no chat row. */
  const member = (c: ChatState) => c.lists.length > 0;
  function forget(id: number) {
    q.dropCp.run(id);
    strikes.delete(id);
    frozen.delete(id);
  }

  function chatRow(c: ChatState, muted: boolean): Row {
    return {
      chat_id: String(c.id), type: c.kind, title: c.title, muted,
      folders: c.lists.filter((l) => l._ === "chatListFolder").map((l) => folders.get((l as Td.chatListFolder).chat_folder_id) ?? String((l as Td.chatListFolder).chat_folder_id)),
      archived: c.lists.some((l) => l._ === "chatListArchive"), member_count: null,
    };
  }
  async function writeChat(c: ChatState): Promise<void> {
    if (!member(c)) return;
    const v = await view(c);
    if (!storesChat(v, settings.muted, settings.exclude)) return;
    store.tx(() => pushRow({ t: "chat", row: chatRow(c, v.muted) }, `chat:${c.id}`));
  }

  /** A chat's checkpoint, seeded at its last message on first sight (never at 0: older history is backfill's, not events). */
  function seed(c: ChatState): number {
    if (c.last) q.seedCp.run(c.id, c.last.id);
    return checkpoint(c.id) ?? 0;
  }

  async function ingestOne(message: Td.message, mode: Mode, agentSent = false): Promise<boolean> {
    if (message.sending_state || message.scheduling_state) return false; // a temporary id waits for its success update
    // A rich message's blocks can be a preview (is_full false) until fetched in full; everything below reads this content.
    const content = await fullContent(td, message, message.content);
    const m = content === message.content ? message : ({ ...message, content } as Td.message);
    const c = await chatOf(m.chat_id);
    const v = await view(c);
    if (!storesChat(v, settings.muted, settings.exclude)) return false;
    if (isIngested(m.chat_id, m.id)) return false;
    const r = m.reply_to?._ === "messageReplyToMessage" && m.reply_to.chat_id === m.chat_id ? m.reply_to : undefined;
    let parentOwn = false;
    let root = m.id;
    if (r) {
      const known = isIngested(m.chat_id, r.message_id);
      // ignore: a failed read reads as none
      parentOwn = known ? known.outgoing === 1 : Boolean((await td.invoke<Td.message>({ _: "getMessageLocally", chat_id: m.chat_id, message_id: r.message_id }).catch(() => undefined))?.is_outgoing);
      root = (q.root.get(m.chat_id, r.message_id) as { root_id: number } | undefined)?.root_id ?? r.message_id;
    }
    const text = formatted(m.content)?.text ?? "";
    const byAgent = agentSent || !!q.agentSent.get(m.chat_id, m.id) || (m.is_outgoing && !!text && !!q.agentWrite.get(m.chat_id, text, now() - 3_600_000));
    const owner = await meNow();
    const verdict = classify(m, {
      chat: v, me: owner, setting: settings.muted, excluded: settings.exclude, agentSent: byAgent, summoned: !!q.summoned.get(m.chat_id, now()),
      isOwnMessage: (chat, id) => (r && id === r.message_id ? parentOwn : isIngested(chat, id)?.outgoing === 1),
    });
    if (!verdict.store) return false;
    const topic = m.topic_id?._ === "messageTopicForum" ? m.topic_id.forum_topic_id : undefined;
    return store.tx(() => {
      if (!q.ingest.run(m.chat_id, m.id, m.is_outgoing ? 1 : 0).changes) return false;
      q.setRoot.run(m.chat_id, m.id, root);
      pushRow({ t: "chat", row: chatRow(c, v.muted) }, `chat:${c.id}`);
      pushRow({ t: "message", row: messageRow(m, { root, mentions_me: verdict.mentions_me, replies_to_me: verdict.replies_to_me }), ...(mode === "live" ? {} : { history: true }), ...(mode === "backfill" ? { baseline: true } : {}) });
      if (verdict.event && mode !== "backfill") {
        const shown = text || `[${messageRow(m, { mentions_me: false, replies_to_me: false }).media_kind ?? "message"}]`;
        const sender = m.sender_id._ === "messageSenderUser" ? m.sender_id.user_id : undefined;
        const thread = topic !== undefined ? `t${topic}` : r ? String(root) : undefined;
        const e: SourceEvent = {
          connection: "telegram_account", resource: String(m.chat_id), id: `${m.chat_id}:${m.id}`, kind: "message", author: senderId(m.sender_id),
          text: shown.slice(0, 2000), ...(shown.length > 2000 ? { truncated: true } : {}), bot: sender !== undefined && bots.get(sender) === true,
          from_owner: ownerAuthored(m, owner), labels: verdict.labels,
          data: { chat_type: c.kind, ...(c.title ? { resource_name: c.title.slice(0, 120) } : {}), mentions_me: verdict.mentions_me, replies_to_me: verdict.replies_to_me, outgoing: m.is_outgoing, ...(thread ? { thread } : {}) },
        };
        push("kernel", e);
      }
      if (mode !== "backfill") {
        q.seedCp.run(m.chat_id, c.last?.id ?? m.id);
        if (!frozen.has(m.chat_id)) q.advanceCp.run(m.chat_id, m.id);
      }
      return true;
    });
  }

  /** A change to a message we hold: its row, and (an edit's text, a delete) an event about the same message, in one transaction.
   * `edit` records the message's last content edit (its occurrence and digest) alongside it, so a retry of that edit reuses
   * its event id; a new occurrence also moves the account's counter, in the same transaction. */
  const changeRow = (chatId: number, messageId: number, item: WarehouseItem, dedupe?: string, event?: Pick<SourceEvent, "id" | "revision" | "deleted" | "text" | "truncated">, edit?: { occurrence: number; digest: string; bumped: boolean }) => {
    if (!isIngested(chatId, messageId)) return;
    store.tx(() => {
      pushRow(item, dedupe);
      if (edit) {
        q.setEdit.run(chatId, messageId, edit.occurrence, edit.digest);
        if (edit.bumped) store.setKv(EDIT_SEQ, String(edit.occurrence));
      }
      // An excluded chat's later edits and deletes stay out of the log, as its new messages do.
      if (event && !settings.exclude.has(chatId)) push("kernel", { connection: "telegram_account", resource: String(chatId), kind: "message", object: `${chatId}:${messageId}`, ...event, id: `${chatId}:${messageId}:${event.id}` } satisfies SourceEvent);
    });
  };

  async function process(u: TdUpdate): Promise<void> {
    switch (u._) {
      case "updateNewMessage":
        await ingestOne((u as unknown as Td.updateNewMessage).message, "live");
        return;
      case "updateMessageSendSucceeded": {
        const x = u as unknown as Td.updateMessageSendSucceeded;
        const pending = q.pending.get(x.message.chat_id, x.old_message_id);
        if (pending)
          store.tx(() => {
            q.pendingDone.run(x.message.id, x.message.chat_id, x.old_message_id);
            q.setAgentSent.run(x.message.chat_id, x.message.id);
          });
        await ingestOne(x.message, "live", !!pending);
        return;
      }
      case "updateMessageSendFailed": {
        const x = u as unknown as Td.updateMessageSendFailed;
        q.pendingFailed.run(x.error.message, x.message.chat_id, x.old_message_id);
        return;
      }
      case "updateMessageContent": {
        const x = u as unknown as Td.updateMessageContent;
        const content = await fullContent(td, { chat_id: x.chat_id, id: x.message_id }, x.new_content);
        // Its revision is the new text's digest and its occurrence counts the message's content changes, so A -> B -> A
        // gets three ids (also within one second, where TDLib's edit dates are equal) and a repeat of the last text, a
        // retry of that occurrence, reuses its id. The occurrence comes from a counter in kv that is never reset, so a
        // disconnect (which clears message_edits) cannot hand an id the kernel has already logged to a later edit.
        // The revision stays the new text's digest.
        const text = formatted(content)?.text ?? "";
        const revision = createHash("sha1").update(text).digest("hex").slice(0, 12);
        const seen = q.edit.get(x.chat_id, x.message_id) as { occurrence: number; digest: string } | undefined;
        const retry = seen?.digest === revision;
        const occurrence = retry ? seen.occurrence : (Number(store.getKv(EDIT_SEQ)) || 0) + 1;
        return changeRow(x.chat_id, x.message_id, { t: "message", row: contentRow(x.chat_id, x.message_id, content) }, undefined,
          { id: `edit:${occurrence}:${revision}`, revision, text: text.slice(0, 2000), ...(text.length > 2000 ? { truncated: true } : {}) },
          { occurrence, digest: revision, bumped: !retry });
      }
      case "updateMessageEdited": {
        const x = u as unknown as Td.updateMessageEdited;
        return changeRow(x.chat_id, x.message_id, { t: "message", row: editedRow(x.chat_id, x.message_id, x.edit_date) });
      }
      case "updateDeleteMessages": {
        const x = u as unknown as Td.updateDeleteMessages;
        if (!x.is_permanent || x.from_cache) return;
        for (const id of x.message_ids) changeRow(x.chat_id, id, { t: "tombstone", row: tombstone(x.chat_id, id) }, undefined, { id: "deleted", deleted: true });
        return;
      }
      case "updateMessageInteractionInfo": {
        const x = u as unknown as Td.updateMessageInteractionInfo;
        // View and forward counts change constantly in channels: only a change of reactions queues a row.
        return changeRow(x.chat_id, x.message_id, { t: "reaction", row: reactionRow(x.chat_id, x.message_id, x.interaction_info) }, `reaction:${x.chat_id}:${x.message_id}`);
      }
      case "updateNewChat": {
        const c = fromTd((u as unknown as Td.updateNewChat).chat);
        chats.set(c.id, c);
        if (member(c) && (await stores(c))) seed(c);
        return writeChat(c);
      }
      case "updateChatTitle":
      case "updateChatNotificationSettings":
      case "updateChatAddedToList":
      case "updateChatRemovedFromList":
      case "updateChatLastMessage": {
        const x = u as unknown as { chat_id: number };
        const c = chats.get(x.chat_id);
        if (!c) return; // TDLib sends updateNewChat first; a chat we never loaded is read with getChat when it matters
        if (u._ === "updateChatTitle") c.title = (u as unknown as Td.updateChatTitle).title;
        if (u._ === "updateChatNotificationSettings") c.notif = (u as unknown as Td.updateChatNotificationSettings).notification_settings;
        if (u._ === "updateChatAddedToList") {
          c.lists.push((u as unknown as Td.updateChatAddedToList).chat_list);
          if (await stores(c)) seed(c);
        }
        if (u._ === "updateChatRemovedFromList") {
          const gone = JSON.stringify((u as unknown as Td.updateChatRemovedFromList).chat_list);
          c.lists = c.lists.filter((l) => JSON.stringify(l) !== gone);
        }
        if (u._ === "updateChatLastMessage") {
          const last = (u as unknown as Td.updateChatLastMessage).last_message;
          if (last && !last.sending_state) {
            c.last = { id: last.id, date: last.date };
            const cp = checkpoint(c.id);
            // First sight of its last message (TDLib may send the chat without one): seed, never reconcile.
            if (cp === undefined) {
              if (member(c) && (await stores(c))) seed(c);
              return;
            }
            // A gap signal: TDLib's newest message for a chat we hold, above its checkpoint, never ingested.
            if (last.id > cp && !isIngested(c.id, last.id) && !frozen.has(c.id) && (await stores(c))) void reconcile([c.id]);
          }
          return;
        }
        return writeChat(c);
      }
      case "updateScopeNotificationSettings": {
        const x = u as unknown as Td.updateScopeNotificationSettings;
        const s = (Object.keys(SCOPE_TD) as Scope[]).find((k) => SCOPE_TD[k] === x.scope._);
        if (!s) return;
        scopes[s] = x.notification_settings.mute_for;
        for (const c of chats.values()) if (scopeOf(c.kind) === s) await writeChat(c);
        return;
      }
      case "updateChatFolders": {
        for (const f of (u as unknown as Td.updateChatFolders).chat_folders) folders.set(f.id, f.name.text.text);
        for (const c of chats.values()) await writeChat(c);
        return;
      }
      case "updateUser": {
        const user = (u as unknown as Td.updateUser).user;
        bots.set(user.id, user.type._ === "userTypeBot");
        store.tx(() => pushRow({ t: "user", row: userRow(user) }, `user:${user.id}`));
        return;
      }
      case "updateConnectionState": {
        const state = (u as unknown as Td.updateConnectionState).state._;
        const was = connection;
        connection = state;
        // Back online after a drop: TDLib refetches what it missed, and we check every chat against its checkpoint too.
        if (state === "connectionStateReady" && was !== undefined && was !== state) void reconcile();
        return;
      }
    }
  }

  function retryLater(id: number) {
    if (stopped) return;
    const t = setTimeout(() => {
      timers.delete(t);
      void reconcile([id]);
    }, RETRY_MS);
    t.unref?.();
    timers.add(t);
  }

  async function reconcileChat(id: number): Promise<void> {
    const cp = checkpoint(id);
    if (cp === undefined) return void frozen.delete(id);
    let newest = cp;
    try {
      const floor = now() / 1000 - settings.backfillDays * 86_400;
      const seen = new Set<number>();
      const missed: Td.message[] = [];
      let from = 0;
      let stalled = false;
      let reachedEnd = false;
      let floorHit = false;
      for (;;) {
        // From 0 the newest page; then strictly older than the oldest seen (offset 0 starts below from_message_id). A page with
        // nothing new is asked once more before it counts as the end (TDLib answers from its local copy first).
        const page = await td.invoke<Td.messages>({ _: "getChatHistory", chat_id: id, from_message_id: from, offset: 0, limit: 100, only_local: false });
        const msgs = page.messages.filter((m): m is Td.message => !!m);
        let fresh = 0;
        let reached = false;
        for (const m of msgs) {
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          fresh++;
          newest = Math.max(newest, m.id);
          if (m.id <= cp) reached = true;
          else if (m.date < floor) reached = floorHit = true;
          else missed.push(m);
        }
        // TDLib may answer with fewer than `limit`: page on until the checkpoint or the window's edge.
        if (reached) {
          reachedEnd = true;
          break;
        }
        if (fresh === 0) {
          if (stalled) break;
          stalled = true;
          continue;
        }
        stalled = false;
        from = Math.min(...msgs.map((m) => m.id));
      }
      missed.sort((a, b) => a.id - b.id);
      for (const m of missed) await ingestOne(m, "reconcile");
      if (floorHit) log.warn({ chat: id, since: new Date(floor * 1000).toISOString() }, "reconcile stopped at the backfill window before the checkpoint: messages older than this are not in the event log");
      // History that stalled before the checkpoint may hide messages between: the checkpoint stays and the read is retried, as a failed one is; after STRIKES it moves on (a cleared chat has nothing below it).
      if (!reachedEnd) {
        const n = (strikes.get(id) ?? 0) + 1;
        if (n < STRIKES) {
          strikes.set(id, n);
          log.warn({ chat: id }, "history stalled before the checkpoint; retrying");
          return retryLater(id);
        }
        log.warn({ chat: id }, "history never reached the checkpoint; moving on");
      }
      // The newest id this read saw, not the newest ingested: a message whose ingest failed meanwhile stays above the mark.
      q.advanceCp.run(id, newest);
      strikes.delete(id);
      frozen.delete(id);
    } catch (err) {
      if (stopped) return;
      if (noAccess(err)) {
        log.info({ chat: id }, "chat no longer accessible; stopped reconciling it");
        return forget(id);
      }
      if (transient(err)) {
        log.warn({ chat: id, err: String(err).slice(0, 200) }, "reconcile failed; retrying");
        return retryLater(id);
      }
      const n = (strikes.get(id) ?? 0) + 1;
      strikes.set(id, n);
      if (n < STRIKES) return retryLater(id);
      strikes.delete(id);
      const c = chats.get(id);
      log.error({ chat: id, err: String(err).slice(0, 200) }, "reconcile gave up; messages since the checkpoint skipped");
      q.advanceCp.run(id, Math.max(newest, c?.last?.id ?? 0));
      frozen.delete(id);
    }
  }

  async function reconcile(chatIds?: number[]): Promise<void> {
    const ids = chatIds ?? (q.cps.all() as { id: number }[]).map((r) => r.id);
    for (const id of ids) frozen.add(id);
    // One chat at a time (paced); a second trigger for a chat already running waits for it, then runs again.
    for (const id of ids) {
      if (stopped) return;
      const prev = running.get(id) ?? Promise.resolve();
      const run = prev.then(() => reconcileChat(id));
      running.set(id, run);
      await run;
      if (running.get(id) === run) running.delete(id);
    }
  }

  /** A warehouse pass: a row Postgres rejects for good (data or constraint error) is set aside so the rows behind it still land; anything else retries. */
  const warehousePass = (wh: SourceStore) =>
    box.warehouse.each(
      async (item: WarehouseItem) => {
        await wh.migrate(DDL);
        await writeRow(wh, item);
      },
      permanent,
      (seq, err) => log.error({ target: "warehouse", seq, err: String((err as Error).message ?? err).slice(0, 300) }, "outbox row rejected for good; set aside"),
    );
  /** A kernel pass, in batches: a row leaves only when the kernel answered for its event (a refusal sets it aside, reported). */
  const kernelPass = (events: KernelEvents) => {
    const scopeNow = () => (q.cps.all() as { id: number }[]).filter((r) => !settings.exclude.has(r.id)).map((r) => String(r.id));
    // The batch is read inside `send`, after the scope was stated: a post whose scope has moved on since is not sent (it waits for the next pass).
    let stated = "";
    const send = box.kernel.events((body) => (scopeNow().sort().join("\n") === stated ? events.post(body) : Promise.reject(new Error("the chat scope changed"))), (x) => log.error({ id: x.id, why: x.why.slice(0, 200) }, "the kernel's log refused an event; set aside"));
    // The chats stored and not excluded now are the scope the owner approved: each pass goes only under a scope the kernel
    // holds, stated afresh first (a chat that arrived meanwhile is in it); when it isn't held nothing is sent and the pass backs off.
    return async () => {
      const scope = scopeNow();
      stated = [...scope].sort().join("\n");
      const held = await events.scope(scope);
      if (stopped) return { sent: 0, left: box.kernel.left() };
      if (!held) {
        const left = box.kernel.left();
        if (left) log.warn({ target: "kernel", left }, "the kernel did not take the chat scope yet; events wait");
        return { sent: 0, left };
      }
      const r = await send();
      // drainLoop backs off quietly on a pass that moved nothing: say why events are waiting.
      if (!r.sent && r.left) log.warn({ target: "kernel", left: r.left }, "the kernel did not take the events yet; retrying");
      return r;
    };
  };
  const loopLog = (target: string) => (msg: string, f?: Record<string, unknown>) => log.warn({ target, ...f }, msg);

  return {
    handle(u) {
      busy++;
      chain = chain
        .then(() => process(u))
        .then(() => { const k = o.capture && CAPTURED.has(u._) ? kept(u) : undefined; if (k) o.capture!(k); })
        .catch((err) => {
          log.warn({ update: u._, err: String((err as Error)?.message ?? err).slice(0, 300) }, "update not handled");
          // A message whose update failed is read back from history (its chat waits for that, so no later message passes it).
          const m = (u as { message?: { chat_id?: unknown } }).message;
          if (typeof m?.chat_id === "number" && !stopped) void reconcile([m.chat_id]);
        })
        .finally(() => void busy--);
      return chain;
    },
    reconcile,
    markAgentSend: (c, t, w) => markAgentSend(store, c, t, w),
    startDrains({ warehouse, kernel }) {
      let wh = warehouse;
      let toWarehouse: ReturnType<typeof warehousePass> | undefined;
      drains.push(
        drainLoop(async () => {
          // No warehouse configured yet: look again in a minute.
          wh ??= SourceStore.fromEnv("telegram");
          if (!wh) return { sent: 0, left: box.warehouse.left(), retryAfterMs: 60_000 };
          return (toWarehouse ??= warehousePass(wh))();
        }, { idleMs: 1000, log: loopLog("warehouse") }),
        drainLoop(kernelPass(kernel.events), { idleMs: 1000, log: loopLog("kernel") }),
      );
    },
    /** One drain of both targets until empty; throws when the kernel took nothing from what is queued (the row stays). */
    async drain({ warehouse, kernel }) {
      if (warehouse) {
        const pass = warehousePass(warehouse);
        while ((await pass()).left > 0 && !stopped);
      }
      const pass = kernelPass(kernel.events);
      for (;;) {
        const r = await pass();
        if (!r.left || stopped) return;
        if (!r.sent) throw new Error("the kernel did not take the events yet");
      }
    },
    liveBusy: () => busy > 0,
    idle: () => chain,
    chat: chatOf,
    stores,
    async ingestHistory(msgs) {
      let n = 0;
      for (const m of msgs) if (await ingestOne(m, "backfill")) n++;
      return n;
    },
    seed,
    stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const d of drains) d.stop();
    },
  };
}

