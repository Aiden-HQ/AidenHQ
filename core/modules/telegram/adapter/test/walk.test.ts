// What the feed cannot prove is reported as a gap marker, and the history reader serves every member chat of an owed range: brand-new chats,
// flood waits, unreachable chats, edits, deletes and reactions inside the span, and a range far older than any fixed floor.
import { updateFeed } from "@aidenhq/core-sdk/adapter";
import { expect, test } from "bun:test";
import { historyPage, type HistoryPage } from "../src/history.js";
import { createIngest } from "../src/ingest.js";
import { openStore } from "../src/store.js";
import { TdError } from "../src/td.js";
import type { Update } from "../src/updates.js";
import { FakeTd } from "./fake-td.js";
import { ME, log, tmp } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 10) / 1000;
const DAY = 86_400;
const text = (t: string) => ({ _: "messageText", text: { _: "formattedText", text: t, entities: [] } });
const msg = (chat: number, id: number, date: number, o: Record<string, unknown> = {}) => ({ id, chat_id: chat, date, is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: 9 }, content: text(`synthetic ${chat}:${id}`), ...o });
type Chat = { id: number; head?: { id: number; date: number }; history: ReturnType<typeof msg>[] };
const chatOf = (c: Chat) => ({ id: c.id, type: { _: "chatTypePrivate", user_id: c.id }, title: `chat ${c.id}`, notification_settings: { use_default_mute_for: false, mute_for: 0 }, chat_lists: [{ _: "chatListMain" }], ...(c.head ? { last_message: c.head } : {}) });

/** A scripted account: its chats and their full histories, newest first as TDLib answers, `limit` per page. */
function world(chats: Chat[], extra: (td: FakeTd) => void = () => {}) {
  const td = new FakeTd().on("getScopeNotificationSettings", { mute_for: 0 }).on("getMessageLocally", { id: 1, is_outgoing: true });
  td.on("loadChats", () => { throw new TdError(404, "Not Found"); });
  td.on("getChats", { chat_ids: chats.map((c) => c.id) });
  td.on("getChat", (r: { chat_id: number }) => {
    const c = chats.find((x) => x.id === r.chat_id);
    if (!c) throw new TdError(400, "Chat not found");
    return chatOf({ ...c, head: c.head ?? (c.history[0] ? { id: c.history[0].id, date: c.history[0].date } : undefined) });
  });
  td.on("getChatHistory", (r: { chat_id: number; from_message_id: number; limit: number }) => ({ messages: (chats.find((x) => x.id === r.chat_id)?.history ?? []).filter((m) => r.from_message_id === 0 || m.id <= r.from_message_id).slice(0, r.limit) }));
  extra(td);
  const store = openStore(tmp("t.sqlite"));
  const feed = updateFeed(store.db);
  const ingest = createIngest({ td, store, feed, me: () => ME, excluded: new Set(), log, now: () => NOW * 1000 });
  const walk = (since: number, until: number, page?: string, now = NOW * 1000): Promise<HistoryPage> =>
    historyPage({ td, ingest, excluded: new Set(), now: () => now, args: { since: new Date(since * 1000).toISOString(), until: new Date(until * 1000).toISOString(), ...(page === undefined ? {} : { page }) } });
  /** Pages until the walk names no next page. */
  async function all(since: number, until: number) {
    const out: Update[] = [];
    const lost: NonNullable<HistoryPage["lost"]> = [];
    let page: string | undefined;
    for (let i = 0; i < 50; i++) {
      const p = await walk(since, until, page);
      out.push(...p.updates);
      lost.push(...(p.lost ?? []));
      if (p.next_page === undefined) return { updates: out, lost };
      page = p.next_page;
    }
    throw new Error("the walk never finished");
  }
  const kinds = (us: Update[]) => us.map((u) => (u.kind === "message" ? `m${u.message_id}` : u.kind === "delete" ? `d${u.message_ids.join(",")}` : u.kind === "edit" ? `e${u.message_id}` : u.kind));
  return { td, store, feed, ingest, walk, all, kinds, emit: (u: object) => ingest.handle({ _: "x", ...u }), feedKinds: () => (feed.page(0, 100).updates as Update[]) };
}

const ids = (c: number, from: number, to: number, date = NOW - DAY) => Array.from({ length: to - from + 1 }, (_, i) => msg(c, to - i, date - i));

test("a connection that came back, an unknown head and a null head each leave a gap marker, naming when TDLib was last alive", async () => {
  const w = world([{ id: 7, history: [msg(7, 5, NOW - 100)] }, { id: 8, history: [] }]);
  await w.emit({ _: "updateNewMessage", message: msg(7, 5, NOW - 100) });
  w.store.setKv("alive_at", String((NOW - 3600) * 1000));
  await w.emit({ _: "updateConnectionState", state: { _: "connectionStateReady" } });
  const gaps = () => w.feedKinds().filter((u) => u.kind === "gap");
  expect(gaps()).toEqual([expect.objectContaining({ kind: "gap", from: new Date((NOW - 3600) * 1000).toISOString() })]);
  // A head the feed holds is no gap; one it has no copy of is.
  await w.emit({ _: "updateChatLastMessage", chat_id: 7, last_message: msg(7, 5, NOW - 100) });
  expect(gaps()).toHaveLength(1);
  await w.emit({ _: "updateChatLastMessage", chat_id: 7, last_message: msg(7, 9, NOW - 50) });
  expect(gaps()).toHaveLength(2);
  // A chat whose head went away, holding messages here: owed. One that held none: nothing.
  await w.emit({ _: "updateChatLastMessage", chat_id: 7 });
  expect(gaps()).toHaveLength(3);
  await w.emit({ _: "updateChatLastMessage", chat_id: 8 });
  expect(gaps()).toHaveLength(3);
});

test("a brand-new DM that arrived while the account was away is read back and announced once; other chats' proven history is read again, never lost", async () => {
  const since = NOW - 3600;
  const w = world([
    { id: 7, history: [msg(7, 6, NOW - 900), msg(7, 5, NOW - 1800), msg(7, 4, NOW - 7200)] },
    { id: 8, history: [msg(8, 1, NOW - 600)] }, // a chat created in the range: its history starts inside it
    { id: 9, history: [msg(9, 1, NOW - 30 * DAY)] }, // nothing in the range: never read
  ]);
  const r = await w.all(since, NOW);
  expect(w.kinds(r.updates).sort()).toEqual(["m1", "m5", "m6"]);
  expect(r.updates.map((u) => (u.kind === "message" ? `${u.chat.id}:${u.message_id}` : ""))).toEqual(expect.arrayContaining(["7:5", "7:6", "8:1"]));
  expect(r.lost).toEqual([]);
  // The chat with nothing in the range was never asked for its history.
  expect(w.td.calls.filter((c) => c._ === "getChatHistory" && (c as { chat_id?: number }).chat_id === 9)).toEqual([]);
});

test("a range 45 days old is read whole: no fixed floor cuts it", async () => {
  const w = world([{ id: 7, history: ids(7, 1, 150, NOW - 45 * DAY + 3600) }]);
  const r = await w.all(NOW - 45 * DAY, NOW);
  expect(r.updates.filter((u) => u.kind === "message")).toHaveLength(150);
});

test("a flood wait on one chat parks it, the others go on, and the walk is never done while a chat waits", async () => {
  let flooded = true;
  const w = world([{ id: 7, history: [msg(7, 1, NOW - 100)] }, { id: 8, history: [msg(8, 1, NOW - 90)] }], (td) => {
    td.on("getChatHistory", (r: { chat_id: number }) => {
      if (r.chat_id === 7 && flooded) throw new TdError(429, "Too Many Requests: retry after 30");
      return { messages: [msg(r.chat_id, 1, NOW - (r.chat_id === 7 ? 100 : 90))] };
    });
  });
  const first = await w.walk(NOW - 1000, NOW);
  expect(w.kinds(first.updates)).toEqual(["m1"]); // chat 8 only
  expect(first.updates[0]).toMatchObject({ chat: { id: "8" } });
  expect(first.next_page).toBeDefined();
  // Only the parked chat is left: the walk waits, and says for how long.
  const wait = await w.walk(NOW - 1000, NOW, first.next_page);
  expect(wait.updates).toEqual([]);
  expect(wait.next_page).toBeDefined();
  expect(wait.yield_ms).toBeGreaterThan(0);
  expect(wait.yield_ms).toBeLessThanOrEqual(30_000);
  flooded = false;
  const later = await w.walk(NOW - 1000, NOW, wait.next_page, NOW * 1000 + 60_000);
  expect(later.updates.filter((u) => u.kind === "message")).toMatchObject([{ chat: { id: "7" } }]);
  expect(later.next_page).toBeUndefined();
});

test("a crash in the middle of a walk resumes from the page the kernel kept, loading the chat lists on a fresh TDLib", async () => {
  const w = world([{ id: 7, history: ids(7, 1, 1000) }]);
  const first = await w.walk(NOW - DAY * 2, NOW);
  expect(first.next_page).toBeDefined();
  // A fresh adapter (its own ingest, and a TDLib that has loaded no chat until loadChats runs) answers the next page from the position alone.
  let loaded = false;
  const again = world([{ id: 7, history: ids(7, 1, 1000) }], (td) => {
    td.on("loadChats", () => {
      loaded = true;
      throw new TdError(404, "Not Found");
    });
    td.on("getChat", (r: { chat_id: number }) => {
      if (!loaded) throw new TdError(400, "Chat not found");
      return chatOf({ id: r.chat_id, head: { id: 1000, date: NOW - DAY }, history: ids(7, 1, 1000) });
    });
  });
  const rest: HistoryPage = await again.walk(NOW - DAY * 2, NOW, first.next_page);
  expect(loaded).toBe(true);
  const got = new Set([...first.updates, ...rest.updates].filter((u) => u.kind === "message").map((u) => (u as { message_id: string }).message_id));
  expect(got.size).toBe(1000);
});

test("a resumed walk loads the chat lists once per TDLib client, not on every page", async () => {
  // One message per page forces several resumed calls without a long history.
  const w = world([{ id: 7, history: ids(7, 1, 15) }], (td) => {
    td.on("getChatHistory", (r: { chat_id: number; from_message_id: number }) => {
      const next = ids(7, 1, 15).find((m) => r.from_message_id === 0 || m.id < r.from_message_id);
      return { messages: next ? [next] : [] };
    });
  });
  const r = await w.all(NOW - DAY * 2, NOW);
  expect(r.updates.filter((u) => u.kind === "message")).toHaveLength(15);
  expect(w.td.calls.filter((c) => c._ === "loadChats")).toHaveLength(2); // main and archive, once
});

test("a chat whose history cannot be reached is skipped without a lost range, is not retried, and the walk finishes", async () => {
  for (const [code, message] of [[400, "Chat not found"], [403, "Can't access the chat"]] as const) {
    const w = world([{ id: 7, history: [msg(7, 1, NOW - 100)] }, { id: 8, history: [msg(8, 1, NOW - 90)] }], (td) => {
      td.on("getChatHistory", (r: { chat_id: number }) => {
        if (r.chat_id === 8) throw new TdError(code, message);
        return { messages: [msg(7, 1, NOW - 100)] };
      });
    });
    const page = await w.walk(NOW - 1000, NOW);
    expect(page.lost).toBeUndefined();
    expect(w.kinds(page.updates)).toEqual(["m1"]);
    expect(page.next_page).toBeUndefined();
    expect(w.td.calls.filter((c) => c._ === "getChatHistory" && (c as { chat_id?: number }).chat_id === 8)).toHaveLength(1);
  }
});

test("a chat in getChats that getChat cannot find is skipped while planning and walking", async () => {
  for (const [code, message] of [[400, "Chat not found"], [403, "Can't access the chat"]] as const) {
    const w = world([{ id: 7, history: [msg(7, 1, NOW - 100)] }], (td) => {
      td.on("getChats", { chat_ids: [7, 8] });
      td.on("getChat", (r: { chat_id: number }) => {
        if (r.chat_id === 8) throw new TdError(code, message);
        return chatOf({ id: 7, head: { id: 1, date: NOW - 100 }, history: [msg(7, 1, NOW - 100)] });
      });
    });
    const since = new Date((NOW - 1000) * 1000).toISOString();
    const until = new Date(NOW * 1000).toISOString();
    const plan = await historyPage({ td: w.td, ingest: w.ingest, excluded: new Set(), args: { since, until, plan: true } });
    expect(plan.chats).toEqual([{ id: "7", type: "dm", muted: false }]);
    const r = await w.all(NOW - 1000, NOW);
    expect(r.lost).toEqual([]);
    expect(w.kinds(r.updates)).toEqual(["m1"]);
    expect(w.td.calls.filter((c) => c._ === "getChatHistory" && (c as { chat_id?: number }).chat_id === 8)).toEqual([]);
  }
});

test("a chat whose getChat fails during the walk is skipped without a lost range and the walk finishes", async () => {
  const w = world([{ id: 7, history: [msg(7, 1, NOW - 100)] }, { id: 8, history: [msg(8, 1, NOW - 90)] }], (td) => {
    td.on("getChat", (r: { chat_id: number }) => {
      if (r.chat_id === 8) throw new TdError(403, "Can't access the chat");
      return chatOf({ id: 7, head: { id: 1, date: NOW - 100 }, history: [msg(7, 1, NOW - 100)] });
    });
  });
  const since = new Date((NOW - 1000) * 1000).toISOString();
  const until = new Date(NOW * 1000).toISOString();
  const page = await historyPage({ td: w.td, ingest: w.ingest, excluded: new Set(), now: () => NOW * 1000, args: { since, until, chats: ["7", "8"] } });
  expect(page.lost).toBeUndefined();
  expect(w.kinds(page.updates)).toEqual(["m1"]);
  expect(page.next_page).toBeUndefined();
  expect(w.td.calls.filter((c) => c._ === "getChat" && (c as { chat_id?: number }).chat_id === 8)).toHaveLength(1);
});

test("an edit and new reactions inside the span are read, a delete only when TDLib says the message is gone, and a short page never deletes", async () => {
  const hist = [msg(7, 6, NOW - 100), msg(7, 5, NOW - 200), msg(7, 4, NOW - 300), msg(7, 3, NOW - 400)];
  const w = world([{ id: 7, history: hist }]);
  // The feed already holds 3, 4, 5 (as live updates) and 2 (which TDLib no longer has).
  for (const id of [2, 3, 4, 5]) await w.emit({ _: "updateNewMessage", message: msg(7, id, NOW - 1000 + id) });
  const base = w.feedKinds().length;
  const edited = { ...msg(7, 4, NOW - 300), edit_date: NOW - 50, content: text("synthetic edited") };
  const reacted = { ...msg(7, 5, NOW - 200), interaction_info: { reactions: { reactions: [{ type: { _: "reactionTypeEmoji", emoji: "+" }, total_count: 1, is_chosen: false }] } } };
  w.td.on("getChatHistory", (r: { from_message_id: number }) => ({ messages: [msg(7, 6, NOW - 100), reacted, edited, msg(7, 3, NOW - 400)].filter((m) => r.from_message_id === 0 || m.id <= r.from_message_id) }));
  w.td.on("getMessages", (r: { message_ids: number[] }) => ({ messages: r.message_ids.map(() => null) }));
  const r = await w.all(NOW - 500, NOW);
  const got = w.feedKinds().slice(base).concat(r.updates);
  expect(got.filter((u) => u.kind === "edit")).toMatchObject([{ message_id: "4", text: "synthetic edited" }]);
  expect(got.filter((u) => u.kind === "reaction")).toMatchObject([{ message_id: "5", reactions: [{ reaction: "+", count: 1 }] }]);
  // 2 is below the span's oldest message (3): not read, not deleted.
  expect(got.filter((u) => u.kind === "delete")).toEqual([]);

  // Between 3 and 6 the server answered 3, 4, 5, 6 and the feed holds nothing else: no candidate, no call. A known id the answer lacks is asked about first.
  await w.emit({ _: "updateNewMessage", message: msg(7, 100, NOW - 250) });
  let asked = 0;
  w.td.on("getMessages", (x: { message_ids: number[] }) => { asked++; return { messages: x.message_ids.map(() => msg(7, 100, NOW - 250)) }; });
  expect((await w.all(NOW - 500, NOW)).updates.filter((u) => u.kind === "delete")).toEqual([]);
  expect(asked).toBeGreaterThan(0); // 100 sits inside the span the answer skipped: confirmed to exist, so it stays
  w.td.on("getMessages", (x: { message_ids: number[] }) => ({ messages: x.message_ids.map((id) => (id === 100 ? null : msg(7, id, NOW - 250))) }));
  // What the last page learned is kept until the kernel has committed it and asks again (an empty call); then it is stored and not found again.
  const last = await w.walk(NOW - 500, NOW);
  expect(last.updates.filter((u) => u.kind === "delete")).toMatchObject([{ message_ids: ["100"] }]);
  expect(last.next_page).toBeDefined();
  expect(w.store.db.prepare("select gone from msg where message_id = 100").get()).toEqual({ gone: 0 });
  const closing = await w.walk(NOW - 500, NOW, last.next_page);
  expect(closing).toEqual({ updates: [] });
  expect(w.store.db.prepare("select gone from msg where message_id = 100").get()).toEqual({ gone: 1 });
  expect((await w.all(NOW - 500, NOW)).updates.filter((u) => u.kind === "delete")).toEqual([]);
});

test("an edit and a reaction a page found are stored as seen once the walk comes back for the next page, and not before", async () => {
  const w = world([{ id: 7, history: ids(7, 1, 1200) }]);
  for (const id of [1150, 1151]) await w.emit({ _: "updateNewMessage", message: msg(7, id, NOW - DAY - (1200 - id)) });
  const edited = { ...msg(7, 1151, NOW - DAY - 49), edit_date: NOW - 50, content: text("edited later") };
  w.td.on("getChatHistory", (r: { from_message_id: number; limit: number }) => ({ messages: ids(7, 1, 1200).map((m) => (m.id === 1151 ? edited : m)).filter((m) => r.from_message_id === 0 || m.id <= r.from_message_id).slice(0, r.limit) }));
  const first = await w.walk(NOW - DAY * 2, NOW);
  expect(first.updates.filter((u) => u.kind === "edit")).toHaveLength(1);
  expect(w.store.db.prepare("select edit_date from msg where message_id = 1151").get()).toEqual({ edit_date: 0 });
  // The same page again (it never committed): the same edit.
  const again = await w.walk(NOW - DAY * 2, NOW);
  expect(again.updates.filter((u) => u.kind === "edit")).toHaveLength(1);
  // Back for the next page: now it is stored, and a further read finds nothing new.
  await w.walk(NOW - DAY * 2, NOW, first.next_page);
  expect(w.store.db.prepare("select edit_date from msg where message_id = 1151").get()).toEqual({ edit_date: NOW - 50 });
});

test("a chat whose history begins inside the range completes: the server's empty answer, asked twice, is the start; a group's creation message is too", async () => {
  const w = world([{ id: 7, history: [msg(7, 2, NOW - 100), msg(7, 1, NOW - 200)] }]);
  const r = await w.all(NOW - 1000, NOW);
  expect(w.kinds(r.updates)).toEqual(["m1", "m2"]);
  const created = world([{ id: 7, history: [msg(7, 2, NOW - 100), msg(7, 1, NOW - 200, { content: { _: "messageSupergroupChatCreate", title: "g" } })] }]);
  const calls = created.td.calls.length;
  await created.all(NOW - 1000, NOW);
  // One page proved it: the second asked-for page of an empty answer never happened.
  expect(created.td.calls.filter((c) => c._ === "getChatHistory")).toHaveLength(1);
  expect(created.td.calls.length).toBeGreaterThan(calls);
});

test("an agent's own message read back later is still the agent's, never the owner's", async () => {
  const w = world([{ id: 7, history: [msg(7, 5, NOW - 100, { is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id } })] }]);
  const id = w.store.sends.begin(7, "k1", "hello -- Aiden");
  w.store.sends.sent(id, 900);
  await w.emit({ _: "updateMessageSendSucceeded", old_message_id: 900, message: msg(7, 5, NOW - 100, { is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id }, content: text("hello -- Aiden") }) });
  const r = await w.all(NOW - 1000, NOW);
  expect(r.updates.filter((u) => u.kind === "message")).toMatchObject([{ message_id: "5", agent_sent: true, from_owner: true }]);
});

test("the walk can name its member chats without reading any, and read only the ones it is asked for", async () => {
  const w = world([{ id: 7, history: [msg(7, 1, NOW - 100)] }, { id: 8, history: [msg(8, 1, NOW - 90)] }]);
  const plan = await historyPage({ td: w.td, ingest: w.ingest, excluded: new Set(), args: { since: new Date((NOW - 1000) * 1000).toISOString(), until: new Date(NOW * 1000).toISOString(), plan: true } });
  expect(plan.chats).toEqual([{ id: "8", type: "dm", muted: false }, { id: "7", type: "dm", muted: false }]);
  expect(w.td.calls.filter((c) => c._ === "getChatHistory")).toEqual([]);
  const got = await historyPage({ td: w.td, ingest: w.ingest, excluded: new Set(), args: { since: new Date((NOW - 1000) * 1000).toISOString(), until: new Date(NOW * 1000).toISOString(), chats: ["8"] } });
  expect(got.updates.map((u) => (u.kind === "message" ? u.chat.id : u.kind))).toEqual(["8"]);
  expect(w.td.calls.filter((c) => c._ === "getChatHistory").map((c) => (c as { chat_id?: number }).chat_id).filter((id) => id !== 8)).toEqual([]);
});

test("a message of the owner's account that Telegram reports as incoming (Saved Messages) is matched to the agent's send by its final id", async () => {
  const w = world([{ id: 7, history: [] }]);
  const id = w.store.sends.begin(7, "k1", "note -- Aiden");
  w.store.sends.sent(id, 900);
  const mine = (t: string, mid: number) => msg(7, mid, NOW - 100, { is_outgoing: false, sender_id: { _: "messageSenderUser", user_id: ME.user_id }, content: text(t) });
  await w.emit({ _: "updateMessageSendSucceeded", old_message_id: 900, message: mine("note -- Aiden", 5) });
  expect(w.feedKinds().filter((u) => u.kind === "message")).toMatchObject([{ message_id: "5", agent_sent: true }]);
});

test("another person's message with the open intent's text neither consumes it nor makes the agent's echo the owner's", async () => {
  const w = world([{ id: 7, history: [] }]);
  w.store.sends.begin(7, "k2", "same words");
  await w.emit({ _: "updateNewMessage", message: msg(7, 5, NOW - 100, { content: text("same words") }) }); // incoming
  await w.emit({ _: "updateNewMessage", message: msg(7, 6, NOW - 90, { is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id }, content: text("same words") }) });
  const out = w.feedKinds().filter((u) => u.kind === "message");
  expect(out[1]).toMatchObject({ message_id: "6", attribution: "unresolved", from_owner: false });
});

test("a message an open send claimed as unresolved stays unresolved when it is read back later", async () => {
  const w = world([{ id: 7, history: [msg(7, 6, NOW - 90, { is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id }, content: text("agent words") })] }]);
  w.store.sends.begin(7, "k3", "agent words");
  await w.emit({ _: "updateNewMessage", message: msg(7, 6, NOW - 90, { is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id }, content: text("agent words") }) });
  const r = await w.all(NOW - 1000, NOW);
  expect(r.updates.filter((u) => u.kind === "message")).toMatchObject([{ message_id: "6", attribution: "unresolved", from_owner: false }]);
});

test("a send confirmed after history saw it as unresolved is the agent's from then on", async () => {
  const mineMsg = msg(7, 6, NOW - 90, { is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id }, content: text("agent words") });
  const w = world([{ id: 7, history: [mineMsg] }]);
  const id = w.store.sends.begin(7, "k4", "other words"); // an open send whose text is not this message's
  w.store.sends.sent(id, 900);
  await w.all(NOW - 1000, NOW); // history stores 6 as unresolved
  await w.emit({ _: "updateMessageSendSucceeded", old_message_id: 900, message: mineMsg });
  const again = await w.all(NOW - 1000, NOW);
  expect(again.updates.filter((u) => u.kind === "message")).toMatchObject([{ message_id: "6", agent_sent: true }]);
});

test("a send whose outcome stayed unknown stops marking the chat's outgoing messages unresolved once its window has passed", async () => {
  const w = world([{ id: 7, history: [] }]);
  w.store.sends.begin(7, "k9", "never confirmed");
  const mineMsg = (id: number) => msg(7, id, NOW - 10, { is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id } });
  await w.emit({ _: "updateNewMessage", message: mineMsg(5) });
  w.store.db.prepare("update agent_send set at = at - 11 * 60 * 1000").run();
  await w.emit({ _: "updateNewMessage", message: mineMsg(6) });
  expect(w.feedKinds().filter((u) => u.kind === "message")).toMatchObject([{ message_id: "5", attribution: "unresolved" }, { message_id: "6", from_owner: true }]);
});

test("an edit TDLib cannot hand back locally is still announced from the update's own content", async () => {
  const w = world([{ id: 7, history: [] }]);
  await w.emit({ _: "updateNewMessage", message: msg(7, 5, NOW - 100) });
  w.td.on("getMessageLocally", () => { throw new TdError(404, "Message not found"); });
  await w.emit({ _: "updateMessageContent", chat_id: 7, message_id: 5, new_content: text("edited") });
  const us = w.feedKinds();
  expect(us.filter((u) => u.kind === "edit")).toMatchObject([{ message_id: "5", text: "edited" }]);
  expect(us.filter((u) => u.kind === "gap")).toEqual([]);
});

test("an expired send intent still keeps a message with its own words unresolved, never the owner's", async () => {
  const w = world([{ id: 7, history: [] }]);
  w.store.sends.begin(7, "k10", "same words");
  w.store.db.prepare("update agent_send set at = 0").run();
  await w.emit({ _: "updateNewMessage", message: msg(7, 5, NOW - 10, { is_outgoing: true, sender_id: { _: "messageSenderUser", user_id: ME.user_id }, content: text("same words") }) });
  expect(w.feedKinds().filter((u) => u.kind === "message")).toMatchObject([{ message_id: "5", attribution: "unresolved", from_owner: false }]);
});
