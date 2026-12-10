// Ingest: TDLib's updates become the normalized updates the module's source reads (updates.ts). It keeps what it needs of the account (chats,
// their mute, who is a bot) and decides only what needs TDLib: mentions, replies to the owner, the reply chain's root, the owner's own words.
// Which chats are stored, and which messages wake triage, is the source's policy. Nothing here marks anything read (td.ts refuses those calls).
import { createHash } from "node:crypto";
import { chatKind, formatted, fromService, isMuted, mentionsMe, ownerAuthored, SCOPE_TD, scopeOf, type Scope } from "./filter.js";
import { chatStates, readPage } from "./readback.js";
import { fullContent } from "./rich.js";
import type { Store } from "./store.js";
import { loadChatList, TdError, type Me, type TdClient, type TdUpdate } from "./td.js";
import type * as Td from "./tdlib-types.js";
import type { Chat, Media, Update } from "./updates.js";

type Feed = { push(update: Update): void };

const DAY = 86_400;
const iso = (s: number) => new Date(s * 1000).toISOString();
/** An edit's identity: its edit time and a hash of the text, so two edits in one second still differ and a redelivery is the same edit. */
export const revisionOf = (editDate: number, text: string | null): string => `${editDate}:${createHash("sha256").update(text ?? "").digest("hex").slice(0, 8)}`;
const rec = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v)) : undefined);

/** A media message's kind and size, never its bytes. */
function mediaOf(content: Td.MessageContent): Media | null {
  if (content._ === "messageText") return null;
  const c = rec(content) ?? {};
  const inner = rec(c.document ?? c.video ?? c.audio ?? c.voice_note ?? c.animation ?? c.video_note ?? c.sticker);
  const sizes = Array.isArray(rec(c.photo)?.sizes) ? (rec(c.photo)?.sizes as unknown[]) : []; // as: checked an array just above
  const file = rec(inner?.document ?? inner?.video ?? inner?.audio ?? inner?.voice ?? inner?.animation ?? inner?.sticker ?? rec(sizes.at(-1))?.photo);
  const size = file?.size ?? file?.expected_size;
  const name = inner?.file_name;
  return { kind: content._.replace(/^message/, "").replace(/^./, (x) => x.toLowerCase()), ...(typeof size === "number" && size > 0 ? { size } : {}), ...(typeof name === "string" && name ? { file_name: name } : {}) };
}

type ChatState = { id: number; type: Td.ChatType; title: string; notif: Td.chatNotificationSettings; lists: Td.ChatList[]; last?: { id: number; date: number } };
const fromTd = (c: Td.chat): ChatState => ({ id: c.id, type: c.type, title: c.title, notif: c.notification_settings, lists: [...(c.chat_lists ?? [])], ...(c.last_message ? { last: { id: c.last_message.id, date: c.last_message.date } } : {}) });

export type Ingest = ReturnType<typeof createIngest>;

export function createIngest(o: { td: TdClient; store: Store; feed: Feed; me: () => Me | undefined; excluded: { has(chatId: number): boolean }; now?: () => number; log: { warn(f: object, m: string): void } }) {
  const { td, store, feed } = o;
  const now = o.now ?? Date.now;
  const q = {
    msg: store.db.prepare("select root_id, outgoing from msg where chat_id = ? and message_id = ?"),
    put: store.db.prepare("insert or ignore into msg (chat_id, message_id, root_id, outgoing, date, edit_date, agent) values (?, ?, ?, ?, ?, ?, ?)"),
    seen: store.db.prepare("select chat_id, max(message_id) as last from msg group by chat_id"),
    react: store.db.prepare("select react_hash from msg where chat_id = ? and message_id = ?"),
    setReact: store.db.prepare("update msg set react_hash = ? where chat_id = ? and message_id = ?"),
    setEdit: store.db.prepare("update msg set edit_date = ? where chat_id = ? and message_id = ?"),
    last: store.db.prepare("select max(message_id) as last from msg where chat_id = ?"),
  };
  const states = chatStates(store.db);
  const chats = new Map<number, ChatState>();
  const scopes = new Map<Scope, number>();
  const folders = new Map<number, string>();
  const bots = new Map<number, boolean>();
  let chain = Promise.resolve();
  let me: Me | undefined;

  /** The signed-in account, asked of TDLib when the auth layer has not read it yet; a different account than the last one forgets the last one's messages. */
  async function owner(): Promise<Me> {
    if (!(o.me() ?? me)) {
      const u = await td.invoke<Td.user>({ _: "getMe" });
      me = { user_id: u.id, usernames: u.usernames?.active_usernames ?? [], name: [u.first_name, u.last_name].filter(Boolean).join(" ") };
    }
    const who = (o.me() ?? me)!;
    // Another account than the last one: nothing of it stays, neither what ingest remembers nor what the source has not read yet.
    const had = store.getKv("account");
    if (had !== String(who.user_id)) store.tx(() => (had && store.db.exec("delete from msg; delete from updates; delete from agent_send; delete from chat_state"), store.setKv("account", String(who.user_id))));
    return who;
  }

  async function chatOf(id: number): Promise<ChatState> {
    const have = chats.get(id);
    if (have) return have;
    const c = fromTd(await td.invoke<Td.chat>({ _: "getChat", chat_id: id }));
    chats.set(id, c);
    return c;
  }
  async function facts(c: ChatState): Promise<Chat> {
    const kind = chatKind(c.type);
    const s = scopeOf(kind);
    if (c.notif.use_default_mute_for && !scopes.has(s)) scopes.set(s, (await td.invoke<Td.scopeNotificationSettings>({ _: "getScopeNotificationSettings", scope: { _: SCOPE_TD[s] } })).mute_for);
    const lists = (l: Td.ChatList) => (l._ === "chatListFolder" ? [folders.get(l.chat_folder_id) ?? String(l.chat_folder_id)] : []);
    return {
      id: String(c.id), type: kind === "secret" ? "dm" : kind, title: c.title, muted: isMuted(c.notif, scopes.get(s) ?? 0),
      folders: c.lists.flatMap(lists), archived: c.lists.some((l) => l._ === "chatListArchive"),
    };
  }
  const stored = (c: ChatState) => chatKind(c.type) !== "secret" && !o.excluded.has(c.id);
  const member = (c: ChatState) => c.lists.length > 0;
  /** A message seen before, in a chat that is still stored: an exclusion added since covers its edits, deletes and reactions too. */
  const kept = async (chat: number, message: number) => known(chat, message) !== undefined && stored(await chatOf(chat));
  const known = (chat: number, message: number) => q.msg.get(chat, message) as { root_id: number; outgoing: number } | undefined; // as: the columns selected

  /** One message as an update, or none: a pending send, a secret or excluded chat, the login-code service. */
  async function message(m: Td.message): Promise<Update | undefined> {
    if (m.sending_state || m.scheduling_state) return undefined; // a temporary id waits for its success update
    const me = await owner();
    const c = await chatOf(m.chat_id);
    if (!stored(c) || fromService(m)) return undefined;
    // A rich message's blocks can be a preview (is_full false) until fetched in full.
    const content = await fullContent(td, m, m.content);
    const r = m.reply_to?._ === "messageReplyToMessage" && m.reply_to.chat_id === m.chat_id ? m.reply_to : undefined;
    let root = m.id;
    let replies = false;
    if (r) {
      const parent = known(m.chat_id, r.message_id);
      // ignore: a failed read reads as none
      replies = parent ? parent.outgoing === 1 : Boolean((await td.invoke<Td.message>({ _: "getMessageLocally", chat_id: m.chat_id, message_id: r.message_id }).catch(() => undefined))?.is_outgoing);
      root = parent?.root_id ?? r.message_id;
    }
    // Whose an outgoing message is: the agent's (its final id was confirmed), unresolved (an agent send is still open in this chat) or the owner's.
    const who = m.is_outgoing ? store.sends.attribute(m.chat_id, m.id) : "owner";
    const user = m.sender_id._ === "messageSenderUser" ? m.sender_id.user_id : undefined;
    const topic = m.topic_id?._ === "messageTopicForum" ? m.topic_id.forum_topic_id : m.topic_id?._ === "messageTopicThread" ? m.topic_id.message_thread_id : undefined;
    return {
      kind: "message", chat: await facts(c), message_id: String(m.id), at: iso(m.date), sender_id: String(user ?? (m.sender_id._ === "messageSenderChat" ? m.sender_id.chat_id : "")),
      outgoing: m.is_outgoing, from_owner: ownerAuthored(m, me) && who !== "unresolved", bot: user !== undefined && bots.get(user) === true,
      text: formatted(content)?.text ?? null, media: mediaOf(content), reply_to_message_id: r ? String(r.message_id) : null,
      thread_root_id: root !== m.id ? String(root) : null, topic_id: topic !== undefined ? String(topic) : null,
      mentions_me: mentionsMe(m, me), replies_to_me: replies, agent_sent: who === "agent", ...(who === "unresolved" ? { attribution: "unresolved" as const } : {}), edit_date: m.edit_date || 0,
    };
  }

  type Seen = Extract<Update, { kind: "message" }>;
  const remember = (up: Seen) => void q.put.run(Number(up.chat.id), Number(up.message_id), Number(up.thread_root_id ?? up.message_id), up.outgoing ? 1 : 0, Math.floor(Date.parse(up.at) / 1000), up.edit_date, up.agent_sent ? 1 : 0);
  /** A live message: remembered and queued in one transaction, so a crash between them loses neither. */
  const emit = (up: Update | undefined) => up && store.tx(() => (up.kind === "message" && (remember(up), store.sends.consume(Number(up.chat.id), Number(up.message_id), up.text)), feed.push(up)));

  async function chatUpdate(c: ChatState): Promise<void> {
    if (stored(c) && member(c)) feed.push({ kind: "chat", chat: await facts(c) });
  }

  async function process(u: TdUpdate): Promise<void> {
    const x = u as Record<string, unknown>; // as: every TDLib update is an object keyed by `_`; each case below reads only its own documented fields
    switch (u._) {
      case "updateNewMessage": {
        emit(await message((x as unknown as Td.updateNewMessage).message)); // as: the case names the update's TDLib type
        return;
      }
      case "updateMessageSendSucceeded": {
        const s = x as unknown as Td.updateMessageSendSucceeded; // as: the case names the update's TDLib type
        // Kept under its final id until it is queued, so a recovery after a failure still tells the agent's own send apart.
        store.sends.final(s.message.chat_id, s.old_message_id, s.message.id);
        emit(await message(s.message));
        return;
      }
      case "updateMessageContent": {
        const c = (x as unknown as Td.updateMessageContent); // as: the case names the update's TDLib type
        if (!(await kept(c.chat_id, c.message_id))) return;
        // This update's text with the message's edit time: the edit's identity is the same live and when read back (the edit time and a hash of the text), and two edits in one second still differ.
        const now = await td.invoke<Td.message>({ _: "getMessageLocally", chat_id: c.chat_id, message_id: c.message_id });
        const content = await fullContent(td, { chat_id: c.chat_id, id: c.message_id }, c.new_content); // this update's own text, never a later edit's
        const text = formatted(content)?.text ?? null;
        const chat = await facts(await chatOf(c.chat_id));
        const edit = { kind: "edit" as const, chat, message_id: String(c.message_id), text, media: mediaOf(content), edit_date: iso(now.edit_date), revision: revisionOf(now.edit_date, text) };
        store.tx(() => (q.setEdit.run(now.edit_date, c.chat_id, c.message_id), feed.push(edit)));
        return;
      }
      case "updateMessageEdited": {
        const e = x as unknown as Td.updateMessageEdited; // as: the case names the update's TDLib type
        if (await kept(e.chat_id, e.message_id)) feed.push({ kind: "edited", chat: await facts(await chatOf(e.chat_id)), message_id: String(e.message_id), at: iso(e.edit_date) });
        return;
      }
      case "updateDeleteMessages": {
        const d = x as unknown as Td.updateDeleteMessages; // as: the case names the update's TDLib type
        const ids = stored(await chatOf(d.chat_id)) ? d.message_ids.filter((id) => known(d.chat_id, id)) : [];
        if (d.is_permanent && !d.from_cache && ids.length) feed.push({ kind: "delete", chat: await facts(await chatOf(d.chat_id)), message_ids: ids.map(String) });
        return;
      }
      case "updateMessageInteractionInfo": {
        const i = x as unknown as Td.updateMessageInteractionInfo; // as: the case names the update's TDLib type
        if (!(await kept(i.chat_id, i.message_id))) return;
        const list = (i.interaction_info?.reactions?.reactions ?? []).map((r) => ({ reaction: r.type._ === "reactionTypeEmoji" ? r.type.emoji : r.type._ === "reactionTypeCustomEmoji" ? `custom:${r.type.custom_emoji_id}` : "paid", count: r.total_count, mine: r.is_chosen }));
        // View and forward counts change constantly in channels: only a change of reactions is an update.
        const hash = JSON.stringify(list);
        if ((q.react.get(i.chat_id, i.message_id) as { react_hash: string } | undefined)?.react_hash === hash) return; // as: the column selected
        const chat = await facts(await chatOf(i.chat_id));
        store.tx(() => (q.setReact.run(hash, i.chat_id, i.message_id), feed.push({ kind: "reaction", chat, message_id: String(i.message_id), reactions: list })));
        return;
      }
      case "updateNewChat": {
        const c = fromTd((x as unknown as Td.updateNewChat).chat); // as: the case names the update's TDLib type
        chats.set(c.id, c);
        return chatUpdate(c);
      }
      case "updateChatTitle":
      case "updateChatNotificationSettings":
      case "updateChatAddedToList":
      case "updateChatRemovedFromList": {
        const c = chats.get(Number(x.chat_id)); // a chat never loaded is read with getChat when it matters
        if (!c) return;
        if (u._ === "updateChatTitle") c.title = String(x.title);
        if (u._ === "updateChatNotificationSettings") c.notif = (x as unknown as Td.updateChatNotificationSettings).notification_settings; // as: the case names the update's TDLib type
        if (u._ === "updateChatAddedToList") c.lists.push((x as unknown as Td.updateChatAddedToList).chat_list); // as: the case names the update's TDLib type
        if (u._ === "updateChatRemovedFromList") {
          const gone = JSON.stringify((x as unknown as Td.updateChatRemovedFromList).chat_list); // as: the case names the update's TDLib type
          c.lists = c.lists.filter((l) => JSON.stringify(l) !== gone);
        }
        return chatUpdate(c);
      }
      case "updateScopeNotificationSettings": {
        const s = x as unknown as Td.updateScopeNotificationSettings; // as: the case names the update's TDLib type
        const scope = (Object.keys(SCOPE_TD) as Scope[]).find((k) => SCOPE_TD[k] === s.scope._); // as: the keys of SCOPE_TD are Scopes
        if (!scope) return;
        scopes.set(scope, s.notification_settings.mute_for);
        for (const c of chats.values()) if (scopeOf(chatKind(c.type)) === scope) await chatUpdate(c);
        return;
      }
      case "updateChatFolders": {
        for (const f of (x as unknown as Td.updateChatFolders).chat_folders) folders.set(f.id, f.name.text.text); // as: the case names the update's TDLib type
        for (const c of chats.values()) await chatUpdate(c);
        return;
      }
      case "updateUser": {
        const user = (x as unknown as Td.updateUser).user; // as: the case names the update's TDLib type
        bots.set(user.id, user.type._ === "userTypeBot");
        feed.push({ kind: "user", user_id: String(user.id), handle: user.usernames?.active_usernames[0] ?? null, display_name: [user.first_name, user.last_name].filter(Boolean).join(" ") || null, is_bot: user.type._ === "userTypeBot" });
        return;
      }
      case "updateConnectionState":
        // Back online after a drop: TDLib fetches no message database's worth of what it missed, so every chat is checked.
        if ((x as unknown as Td.updateConnectionState).state._ === "connectionStateReady") void reconcile(); // as: the case names the update's TDLib type
        return;
    }
  }

  /** The chats seen before whose newest message is above the newest seen: what arrived while the adapter was down, read back from history. */
  async function reconcile(): Promise<void> {
    // The positions are read before anything awaits: a live message stored while the lists load must not raise the floor past one that arrived while the adapter was down.
    const seen = q.seen.all() as { chat_id: number; last: number }[]; // as: the columns selected
    // A fresh start has no chat loaded, and getChat refuses every one ("Chat not found"): the lists are loaded first, so what arrived while the adapter was down is found.
    for (const list of [{ _: "chatListMain" }, { _: "chatListArchive" }]) await loadChatList(td, list).catch((err: unknown) => o.log.warn({ err: String(err).slice(0, 200) }, "loading the chat list before the read-back failed; chats not loaded are skipped"));
    // A chat's floor is its checkpoint when a completed read-back set one (a live message never raises it), else the newest message seen.
    for (const { chat_id, last } of seen) await recover(chat_id, states.get(chat_id)?.checkpoint_id ?? last);
  }

  /** One chat's messages above `last` (up to `upTo`), read back from history and queued in order. */
  async function recover(chat_id: number, last: number, upTo = Infinity): Promise<void> {
    const floor = now() / 1000 - 30 * DAY;
    try {
      const c = fromTd(await td.invoke<Td.chat>({ _: "getChat", chat_id }));
      chats.set(c.id, c);
      if (!c.last || c.last.id <= last) return void states.advance(chat_id, last, 0);
      const missed: Td.message[] = [];
      let reached = false;
      // TDLib answers a page from its local copy first, often only the newest message: an empty page is asked once more before it counts as the end.
      for (let from = 0, stalled = false; ; ) {
        const page = await readPage(td, chat_id, from);
        if (!page.length) {
          if (stalled) break;
          stalled = true;
          continue;
        }
        stalled = false;
        missed.push(...page.filter((m) => m.id > last && m.id <= upTo && m.date >= floor));
        from = Math.min(...page.map((m) => m.id));
        if (from <= last || page.some((m) => m.date < floor)) {
          reached = true;
          break;
        }
      }
      for (const m of missed.sort((a, b) => a.id - b.id)) if (!known(m.chat_id, m.id)) await enqueue(m);
      // Complete: only now is everything up to the newest message proven (an upTo read, a failed live update's, proves nothing past it),
      // and only when the walk reached the floor: an empty answer is not the end of history.
      if (upTo === Infinity && reached) states.advance(chat_id, c.last.id, c.last.date);
    } catch (err) {
      states.fail(chat_id, now(), err instanceof TdError ? err.retryAfterS : undefined);
      o.log.warn({ chat: chat_id, err: String(err).slice(0, 200) }, "reconcile of a chat failed; its checkpoint stays where it was");
    }
  }
  const enqueue = async (m: Td.message) => emit(await message(m));

  return {
    /** Updates are handled one at a time, in order. TDLib redelivers none: a message whose update failed is read back from its
     *  chat's history before the next update, so no later message raises the chat's recovery floor past it. Only up to that
     *  message: a later one is still to come as its own update (an agent's send, told apart there). */
    handle(u: TdUpdate): Promise<void> {
      chain = chain.then(() => process(u)).catch(async (err) => {
        o.log.warn({ update: u._, err: String(err).slice(0, 300) }, "update not handled");
        const m = (u as { message?: { chat_id?: unknown; id?: unknown } }).message; // as: a message update names its message; any other has none
        if (typeof m?.chat_id === "number" && typeof m.id === "number") await recover(m.chat_id, (q.last.get(m.chat_id) as { last: number | null }).last ?? m.id - 1, m.id); // as: the column selected
      });
      return chain;
    },
    reconcile,
    /** One message as a history update (remembered, never queued): the history walk's. */
    async message(m: Td.message): Promise<Update | undefined> {
      const up = await message(m);
      if (up?.kind === "message") remember(up);
      return up;
    },
  };
}
