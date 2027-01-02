// Ingest: TDLib's updates become the normalized updates the module's source reads (updates.ts). It keeps what it needs of the account (chats,
// their mute, who is a bot) and decides only what needs TDLib: mentions, replies to the owner, the reply chain's root, the owner's own words.
// Which chats are stored, and which messages wake triage, is the source's policy. Nothing here marks anything read (td.ts refuses those calls).
import { createHash } from "node:crypto";
import { chatKind, formatted, fromService, isMuted, mentionedUsers, mentionsMe, ownerAuthored, SCOPE_TD, scopeOf, type Scope } from "./filter.js";
import { fullContent } from "./rich.js";
import type { Store } from "./store.js";
import type { Me, TdClient, TdUpdate } from "./td.js";
import type * as Td from "./tdlib-types.js";
import type { Chat, Media, Update } from "./updates.js";

type Feed = { push(update: Update): void };

const iso = (s: number) => new Date(s * 1000).toISOString();
/** An edit's identity: its edit time and a hash of the text, so two edits in one second still differ and a redelivery is the same edit. */
export const revisionOf = (editDate: number, text: string | null): string => `${editDate}:${createHash("sha256").update(text ?? "").digest("hex").slice(0, 8)}`;
/** A short name for a reactions state, empty for none: what a message was last stored with. */
const reactionHash = (list: unknown[]): string => (list.length ? createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16) : "");
const reactionList = (info: Td.messageInteractionInfo | undefined | null) =>
  (info?.reactions?.reactions ?? []).map((r) => ({ reaction: r.type._ === "reactionTypeEmoji" ? r.type.emoji : r.type._ === "reactionTypeCustomEmoji" ? `custom:${r.type.custom_emoji_id}` : "paid", count: r.total_count, mine: r.is_chosen }));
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
/** What a walk page learned about a stored message, kept until that page has committed. */
export type Write = { k: "edit" | "react" | "gone"; chat: number; id: number; v: number | string; from: number | string };

export function createIngest(o: { td: TdClient; store: Store; feed: Feed; me: () => Me | undefined; excluded: { has(chatId: number): boolean }; now?: () => number; log: { warn(f: object, m: string): void } }) {
  const { td, store, feed } = o;
  const now = o.now ?? Date.now;
  const q = {
    msg: store.db.prepare("select root_id, outgoing, agent, edit_date, react_hash, gone from msg where chat_id = ? and message_id = ?"),
    // A confirmed agent send replaces an earlier unresolved claim of the same message.
    put: store.db.prepare("insert into msg (chat_id, message_id, root_id, outgoing, date, edit_date, agent) values (?, ?, ?, ?, ?, ?, ?) on conflict (chat_id, message_id) do update set agent = 1 where excluded.agent = 1"),
    react: store.db.prepare("select react_hash from msg where chat_id = ? and message_id = ?"),
    setReact: store.db.prepare("update msg set react_hash = ? where chat_id = ? and message_id = ?"),
    setEdit: store.db.prepare("update msg set edit_date = ? where chat_id = ? and message_id = ?"),
    setEditFrom: store.db.prepare("update msg set edit_date = ? where chat_id = ? and message_id = ? and edit_date = ?"),
    setReactFrom: store.db.prepare("update msg set react_hash = ? where chat_id = ? and message_id = ? and react_hash = ?"),
    setGone: store.db.prepare("update msg set gone = 1 where chat_id = ? and message_id = ?"),
    allGone: store.db.prepare("update msg set gone = 1 where chat_id = ?"),
    span: store.db.prepare("select message_id from msg where chat_id = ? and message_id > ? and message_id < ? and gone = 0"),
    any: store.db.prepare("select 1 as x from msg where chat_id = ? and gone = 0 limit 1"),
  };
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
    if (had !== String(who.user_id)) store.tx(() => (had && store.db.exec("delete from msg; delete from updates; delete from agent_send"), store.setKv("account", String(who.user_id))));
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
      // TDLib announces a user before any chat names them.
      bot: c.type._ === "chatTypePrivate" && bots.get(c.type.user_id) === true,
    };
  }
  const stored = (c: ChatState) => chatKind(c.type) !== "secret" && !o.excluded.has(c.id);
  const member = (c: ChatState) => c.lists.length > 0;
  /** A message seen before, in a chat that is still stored: an exclusion added since covers its edits, deletes and reactions too. */
  const kept = async (chat: number, message: number) => known(chat, message) !== undefined && stored(await chatOf(chat));
  type Known = { root_id: number; outgoing: number; agent: number; edit_date: number; react_hash: string; gone: number };
  const known = (chat: number, message: number) => q.msg.get(chat, message) as Known | undefined; // as: the columns selected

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
    let repliedTo: string | null = null;
    if (r) {
      const parent = known(m.chat_id, r.message_id);
      // ignore: a failed read reads as none
      const read = await td.invoke<Td.message>({ _: "getMessageLocally", chat_id: m.chat_id, message_id: r.message_id }).catch(() => undefined);
      replies = parent ? parent.outgoing === 1 : Boolean(read?.is_outgoing);
      repliedTo = read?.sender_id?._ === "messageSenderUser" && read.sender_id.user_id !== me.user_id ? String(read.sender_id.user_id) : null;
      root = parent?.root_id ?? r.message_id;
    }
    // Whose an outgoing message is: the agent's (its final id was confirmed), unresolved (an agent send is still open in this chat) or the owner's.
    const user = m.sender_id._ === "messageSenderUser" ? m.sender_id.user_id : undefined;
    // The owner's account wrote it: an outgoing message, or one Telegram reports as incoming from the owner's own user id (Saved Messages). Whose it is: the agent's (kept
    // from when its final id was confirmed), unresolved (kept from when an open send claimed it) or the owner's.
    const mine = m.is_outgoing || user === me.user_id;
    const had = known(m.chat_id, m.id)?.agent;
    const attr = mine ? store.sends.attribute(m.chat_id, m.id, formatted(content)?.text ?? null) : "owner";
    const who = attr === "agent" || had === 1 ? "agent" : had === 2 && mine ? "unresolved" : attr;
    const topic = m.topic_id?._ === "messageTopicForum" ? m.topic_id.forum_topic_id : m.topic_id?._ === "messageTopicThread" ? m.topic_id.message_thread_id : undefined;
    return {
      kind: "message", chat: await facts(c), message_id: String(m.id), at: iso(m.date), sender_id: String(user ?? (m.sender_id._ === "messageSenderChat" ? m.sender_id.chat_id : "")),
      outgoing: m.is_outgoing, from_owner: ownerAuthored(m, me) && who !== "unresolved", bot: user !== undefined && bots.get(user) === true,
      text: formatted(content)?.text ?? null, media: mediaOf(content), reply_to_message_id: r ? String(r.message_id) : null,
      thread_root_id: root !== m.id ? String(root) : null, topic_id: topic !== undefined ? String(topic) : null,
      mentions_me: mentionsMe(m, me), mentioned: mentionedUsers(m).filter((id) => id !== String(me.user_id)), reply_to_sender: repliedTo, replies_to_me: replies, agent_sent: who === "agent", ...(who === "unresolved" ? { attribution: "unresolved" as const } : {}), edit_date: m.edit_date || 0,
    };
  }

  type Seen = Extract<Update, { kind: "message" }>;
  const remember = (up: Seen) => void q.put.run(Number(up.chat.id), Number(up.message_id), Number(up.thread_root_id ?? up.message_id), up.outgoing ? 1 : 0, Math.floor(Date.parse(up.at) / 1000), up.edit_date, up.agent_sent ? 1 : up.attribution === "unresolved" ? 2 : 0);
  /** A live message: remembered and queued in one transaction, so a crash between them loses neither. */
  const emit = (up: Update | undefined) => up && store.tx(() => (up.kind === "message" && (remember(up), store.sends.consume(Number(up.chat.id), Number(up.message_id), up.outgoing ? up.text : null)), feed.push(up)));

  async function chatUpdate(c: ChatState): Promise<void> {
    if (stored(c) && member(c)) feed.push({ kind: "chat", chat: await facts(c) });
  }

  /** The feed's own marker that a stretch may have gone unseen: the source tells core, which owes the range and reads it back through the walk. */
  const gap = () => feed.push({ kind: "gap", from: alive() });
  /** The last moment TDLib was alive, as far as this feed knows: written at most once a minute. A connection that drops while this adapter stays up still answers its feed, so core's own coverage cannot say where the silence began. */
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

  async function process(u: TdUpdate): Promise<void> {
    const x = u as Record<string, unknown>; // as: every TDLib update is an object keyed by `_`; each case below reads only its own documented fields
    // Any update but a connection's own proves TDLib was reachable until now.
    if (u._ !== "updateConnectionState") touch();
    if (u._ === "updateConnectionState" && (x as unknown as Td.updateConnectionState).state._ === "connectionStateReady") { // as: the case names the update's TDLib type
      // Back online after a drop, or the adapter's start: TDLib keeps no message database here, so what came in meanwhile is owed.
      gap();
      lastAlive = 0;
      touch();
      return;
    }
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
        // Its edit time is the message's own; a message TDLib cannot hand back locally is edited now, as far as this feed can tell.
        const local = (await td.invoke<Td.message>({ _: "getMessageLocally", chat_id: c.chat_id, message_id: c.message_id }).catch(() => undefined))?.edit_date;
        const editedAt = local ?? Math.floor(now() / 1000);
        const content = await fullContent(td, { chat_id: c.chat_id, id: c.message_id }, c.new_content); // this update's own text, never a later edit's
        const text = formatted(content)?.text ?? null;
        const chat = await facts(await chatOf(c.chat_id));
        const edit = { kind: "edit" as const, chat, message_id: String(c.message_id), text, media: mediaOf(content), edit_date: iso(editedAt), revision: revisionOf(editedAt, text) };
        // A time this feed only guessed is not the message's edit time: the stored one stays, so a recovery still finds the edit with its real time.
        store.tx(() => (local === undefined || q.setEdit.run(editedAt, c.chat_id, c.message_id), feed.push(edit)));
        return;
      }
      case "updateMessageEdited": {
        const e = x as unknown as Td.updateMessageEdited; // as: the case names the update's TDLib type
        if (await kept(e.chat_id, e.message_id)) feed.push({ kind: "edited", chat: await facts(await chatOf(e.chat_id)), message_id: String(e.message_id), at: iso(e.edit_date) });
        return;
      }
      case "updateDeleteMessages": {
        const d = x as unknown as Td.updateDeleteMessages; // as: the case names the update's TDLib type
        const ids = stored(await chatOf(d.chat_id)) ? d.message_ids.filter((id) => known(d.chat_id, id)?.gone === 0) : [];
        if (d.is_permanent && !d.from_cache && ids.length) {
          const chat = await facts(await chatOf(d.chat_id));
          store.tx(() => (ids.forEach((id) => q.setGone.run(d.chat_id, id)), feed.push({ kind: "delete", chat, message_ids: ids.map(String) })));
        }
        return;
      }
      case "updateMessageInteractionInfo": {
        const i = x as unknown as Td.updateMessageInteractionInfo; // as: the case names the update's TDLib type
        if (!(await kept(i.chat_id, i.message_id))) return;
        const list = reactionList(i.interaction_info);
        // View and forward counts change constantly in channels: only a change of reactions is an update.
        const hash = reactionHash(list);
        if (((q.react.get(i.chat_id, i.message_id) as { react_hash: string } | undefined)?.react_hash ?? "") === hash) return; // as: the column selected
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
      case "updateChatLastMessage": {
        const l = x as unknown as Td.updateChatLastMessage; // as: the case names the update's TDLib type
        const c = await chatOf(l.chat_id);
        if (!stored(c)) return;
        const m = l.last_message;
        // A head this feed has no copy of, once every update before it is handled (this runs in the chain), is a message it missed; a chat whose head went away but holds messages here may have lost some.
        if (m ? !m.sending_state && !m.scheduling_state && !fromService(m) && !known(l.chat_id, m.id) : q.any.get(l.chat_id) !== undefined) gap();
        return;
      }
    }
  }


  return {
    /** Updates are handled one at a time, in order. TDLib redelivers none: an update that failed leaves a gap marker, so the range it sat in is read back. */
    handle(u: TdUpdate): Promise<void> {
      chain = chain.then(() => process(u)).catch((err) => {
        o.log.warn({ update: u._, err: String(err).slice(0, 300) }, "update not handled; its range is owed");
        gap();
      });
      return chain;
    },
    /** A chat's facts as the source's storage policy reads them (kind and mute). */
    async chatFacts(id: number): Promise<Chat> {
      return facts(await chatOf(id));
    },
    /**
     * A conversation this adapter deleted for both sides: TDLib reports deletes only for the messages it still holds, and its message database is off
     * here, so the source is told to tombstone every message it stored for the chat. `before` is the chat as TDLib answered it before
     * `deleteChatHistory(remove_from_chat_list)`: asking again after the delete can no longer find it, so the purge never depends on that.
     */
    async purged(chatId: number, before?: Td.chat): Promise<void> {
      const c = before ? fromTd(before) : await chatOf(chatId);
      if (!stored(c)) return;
      const chat = await facts(c);
      store.tx(() => (q.allGone.run(chatId), feed.push({ kind: "purge", chat })));
    },
    /** The adapter signed in (or restarted): whatever came in while it was away is owed. */
    gap,
    /**
     * One message read back from TDLib's history, with what changed on it since it was stored: its own update (always: a recovery announces what was
     * never announced, and the receipts keep what was), an edit when its edit time moved, and its reactions when they differ (rows only). What this
     * learned about a stored message comes back as `writes`, applied only once the page that carried the updates has committed (`apply`): a page
     * that fails to commit is read again and finds the same changes.
     */
    async read(m: Td.message): Promise<{ updates: Update[]; writes: Write[] }> {
      const prev = known(m.chat_id, m.id);
      const up = await message(m);
      if (up?.kind !== "message") return { updates: [], writes: [] };
      const out: Update[] = [up];
      const writes: Write[] = [];
      const list = reactionList(m.interaction_info);
      const hash = reactionHash(list);
      store.tx(() => remember(up));
      if (prev && m.edit_date > prev.edit_date) {
        writes.push({ k: "edit", chat: m.chat_id, id: m.id, v: m.edit_date, from: prev.edit_date });
        out.push({ kind: "edit", chat: up.chat, message_id: up.message_id, text: up.text, media: up.media, edit_date: iso(m.edit_date), revision: revisionOf(m.edit_date, up.text) });
      }
      if ((prev?.react_hash ?? "") !== hash) {
        writes.push({ k: "react", chat: m.chat_id, id: m.id, v: hash, from: prev?.react_hash ?? "" });
        out.push({ kind: "reaction", chat: up.chat, message_id: up.message_id, reactions: list });
      }
      return { updates: out, writes };
    },
    /**
     * Messages this feed holds strictly between `lo` and `hi` that a read of that span did not return (`present` is what it did): each is asked of
     * TDLib by id, and only an answer that it no longer exists makes it a delete, since a delete blanks the stored text.
     */
    async gone(chat: number, lo: number, hi: number, present: ReadonlySet<number>): Promise<{ updates: Update[]; writes: Write[] }> {
      const none = { updates: [], writes: [] };
      const c = await chatOf(chat);
      if (!stored(c)) return none;
      const candidates = (q.span.all(chat, lo, hi) as { message_id: number }[]).map((r) => r.message_id).filter((id) => !present.has(id)); // as: the column selected
      if (!candidates.length) return none;
      const got = await td.invoke<{ messages: (Td.message | null)[] }>({ _: "getMessages", chat_id: chat, message_ids: candidates });
      if (got.messages.length !== candidates.length) return none;
      const ids = candidates.filter((_, i) => got.messages[i] == null);
      if (!ids.length) return none;
      return { updates: [{ kind: "delete", chat: await facts(c), message_ids: ids.map(String) }], writes: ids.map((id) => ({ k: "gone" as const, chat, id, v: 1, from: 0 })) };
    },
    /** The writes a committed walk page carried: what each message's stored copy now matches. */
    apply(writes: Write[]): void {
      store.tx(() => {
        for (const w of writes) {
          // Only over the state the read saw: a live update that moved it since keeps its own.
          if (w.k === "edit") q.setEditFrom.run(w.v, w.chat, w.id, w.from);
          else if (w.k === "react") q.setReactFrom.run(w.v, w.chat, w.id, w.from);
          else q.setGone.run(w.chat, w.id);
        }
      });
    },
  };
}
