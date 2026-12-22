// The one history reader (`telegram_history {since, until, page}`): the first connect's silent backfill and the kernel's recovery walk of an owed range read
// every member chat of the account the same way, from its newest message back to `since`, a bounded number of pages per call. TDLib keeps no message
// database here, so this is the only way to what the feed missed. The kernel owns coverage and the range (it freezes `until`, keeps `page` between
// calls and clears the debt only on the call that answers no `next_page`); this file owns only where each chat's read has got to, in `page`.
//
// A chat is proven when the read reaches `since` (a message at or before it), its first message (the service message that created it), or the
// server answers that nothing is older, asked twice. A chat that cannot be reached (not found or inaccessible) is skipped and retired from the
// walk, never reported as a lost range. A flood wait or a failed read parks that one chat; the others go on, and a call with only parked chats
// left answers `yield_ms` and the same walk, never `done`.
import { z } from "zod";
import type { Ingest, Write } from "./ingest.js";
import { loadChatList, TdError, type TdClient } from "./td.js";
import type * as Td from "./tdlib-types.js";
import type { Update } from "./updates.js";

export const PAGE = 100;
/** Pages read in one call: the kernel takes turns between a walk's calls and live reads. */
const PAGES_PER_CALL = 8;
const SERVICE_CREATED = new Set(["messageBasicGroupChatCreate", "messageSupergroupChatCreate", "messageChatUpgradeTo", "messageChatUpgradeFrom"]);

/** One page of a chat's history older than `from` (0 = the newest), as TDLib answers it. The anchor itself is dropped: a page holding only the anchor is an empty one. */
export async function readPage(td: TdClient, chat_id: number, from: number, limit = PAGE): Promise<Td.message[]> {
  const page = await td.invoke<Td.messages>({ _: "getChatHistory", chat_id, from_message_id: from, offset: 0, limit, only_local: false });
  return page.messages.filter((m): m is Td.message => !!m && (from === 0 || m.id < from));
}

/** A wait after `fails` failures in a row: 5 s doubling to an hour, or longer when TDLib named one. */
export const backoffMs = (fails: number, retryAfterS?: number): number => Math.max(Math.min(2 ** fails * 5_000, 3_600_000), (retryAfterS ?? 0) * 1000);

// One chat's place: the anchor (the oldest message read, 0 before the first page), whether the last answer was empty, and failures in a row.
const Cur = z.strictObject({ id: z.number().int(), from: z.number().int(), empty: z.number().int(), fails: z.number().int() });
// `pend`: what the previous page learned about stored messages, applied now that the kernel has come back for the next page (it committed the last one).
const Walk = z.strictObject({ todo: z.array(z.number().int()), cur: Cur.optional(), parked: z.array(Cur.extend({ at: z.number() })), pend: z.array(z.strictObject({ k: z.enum(["edit", "react", "gone"]), chat: z.number().int(), id: z.number().int(), v: z.union([z.number(), z.string()]), from: z.union([z.number(), z.string()]) })).default([]) });
type Walk = z.infer<typeof Walk>;
/** `plan`: answer the member chats with the facts the source's storage policy reads, reading none. `chats`: read only these (the ones the policy keeps). */
export type HistoryArgs = { since: string; until: string; page?: string; plan?: true; chats?: string[] };
export type HistoryPage = { chats?: { id: string; type: string; muted: boolean }[]; updates: Update[]; next_page?: string; yield_ms?: number; lost?: { from: string; to: string; why: string }[] };

/** A TDLib answer that means this chat cannot be reached: gone or inaccessible. */
const unreachable = (err: unknown): boolean => err instanceof TdError && (err.code === 400 || err.code === 403 || err.code === 404);

const LISTS = [{ _: "chatListMain" }, { _: "chatListArchive" }];

// TDLib loads a chat list once per client; remember it so a resumed walk's every page does not call loadChats again.
const listsLoaded = new WeakSet<TdClient>();

async function ensureChatLists(td: TdClient): Promise<void> {
  if (listsLoaded.has(td)) return;
  for (const list of LISTS) await loadChatList(td, list);
  listsLoaded.add(td);
}

/** The chats to read: every member chat of the account (main list and archive) that is not secret or excluded and has a message at or after `since`, newest activity first. */
async function plan(td: TdClient, since: number, excluded: { has(id: number): boolean }): Promise<number[]> {
  const found = new Map<number, number>();
  for (const list of LISTS) {
    await loadChatList(td, list);
    for (const id of (await td.invoke<Td.chats>({ _: "getChats", chat_list: list, limit: 100_000 })).chat_ids) {
      let c: Td.chat;
      try {
        c = await td.invoke<Td.chat>({ _: "getChat", chat_id: id });
      } catch (err) {
        if (unreachable(err)) continue;
        throw err;
      }
      const at = c.last_message?.date ?? 0;
      if (excluded.has(id) || c.type._ === "chatTypeSecret" || at < since) continue;
      found.set(id, at);
    }
  }
  listsLoaded.add(td);
  return [...found].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

export async function historyPage(o: { td: TdClient; ingest: Ingest; excluded: { has(id: number): boolean }; args: HistoryArgs; now?: () => number }): Promise<HistoryPage> {
  const { td, ingest, args } = o;
  const now = o.now ?? Date.now;
  const since = Date.parse(args.since) / 1000;
  const until = Date.parse(args.until) / 1000;
  if (args.plan) {
    const chats = await Promise.all((await plan(td, since, o.excluded)).map((id) => ingest.chatFacts(id)));
    return { updates: [], chats: chats.map((c) => ({ id: c.id, type: c.type, muted: c.muted })) };
  }
  // `chats` is the plan call's answer as the storage policy kept it, in the plan's order: listing every chat again would cost the walk a
  // second enumeration before its first page. An excluded chat named there is still skipped.
  const todo = async () => (args.chats === undefined ? plan(td, since, o.excluded) : args.chats.map(Number).filter((id) => Number.isSafeInteger(id) && !o.excluded.has(id)));
  // TDLib answers getChat only for chats it has loaded, and a fresh process starts with none: a resumed walk, or a `chats` list planned
  // before a restart, must load the lists first or accessible chats would answer 400 and be retired as unreachable.
  if (args.page !== undefined || args.chats !== undefined) await ensureChatLists(td);
  const w: Walk = args.page === undefined ? { todo: await todo(), parked: [], pend: [] } : Walk.parse(JSON.parse(args.page));
  ingest.apply(w.pend);
  w.pend = [];
  const writes: Write[] = [];
  const updates: Update[] = [];
  const park = (c: z.infer<typeof Cur>, err: unknown) => {
    const fails = c.fails + 1;
    w.parked.push({ ...c, fails, at: now() + backoffMs(fails, err instanceof TdError ? err.retryAfterS : undefined) });
  };

  for (let pages = 0; pages < PAGES_PER_CALL; ) {
    if (!w.cur) {
      const due = w.parked.findIndex((p) => p.at <= now());
      const id = due >= 0 ? undefined : w.todo.shift();
      if (due >= 0) {
        const { at: _at, ...c } = w.parked.splice(due, 1)[0]!;
        w.cur = c;
      } else if (id !== undefined) w.cur = { id, from: 0, empty: 0, fails: 0 };
      else break;
    }
    const c = w.cur;
    try {
      const chat = await td.invoke<Td.chat>({ _: "getChat", chat_id: c.id });
      const head = chat.last_message;
      // Nothing at or after `since` in a chat whose newest message is older: it has nothing to read.
      if (!head || head.date < since) {
        w.cur = undefined;
        continue;
      }
      pages++;
      const page = await readPage(td, c.id, c.from);
      if (!page.length) {
        // Asked twice, because TDLib answers a first request from what it holds in memory: the server's empty answer is the start of the history.
        if (c.empty >= 1) w.cur = undefined;
        else w.cur = { ...c, empty: 1, fails: 0 };
        continue;
      }
      const ids = new Set(page.map((m) => m.id));
      const lo = Math.min(...ids);
      for (const m of page.sort((a, b) => a.id - b.id)) {
        if (m.date < since || m.date > until) continue;
        const r = await ingest.read(m);
        updates.push(...r.updates);
        writes.push(...r.writes);
      }
      // Deletes are read only inside the contiguous span the server just answered: above this page's oldest message and below the anchor.
      const g = await ingest.gone(c.id, lo, c.from === 0 ? Infinity : c.from, ids);
      updates.push(...g.updates);
      writes.push(...g.writes);
      const reached = page.some((m) => m.date <= since || SERVICE_CREATED.has(m.content._));
      w.cur = reached ? undefined : { id: c.id, from: lo, empty: 0, fails: 0 };
    } catch (err) {
      if (!unreachable(err)) park(c, err);
      w.cur = undefined;
    }
  }
  const more = w.cur !== undefined || w.todo.length > 0 || w.parked.length > 0;
  const base: HistoryPage = { updates };
  // A last page that learned something is not the last answer: the writes are applied once the kernel has committed it and asks again, and that call is empty.
  if (!more && writes.length === 0) return base;
  const wait = w.cur === undefined && w.todo.length === 0 && w.parked.length > 0 ? Math.max(0, Math.min(...w.parked.map((p) => p.at)) - now()) : undefined;
  w.pend = writes;
  return { ...base, next_page: JSON.stringify(w), ...(wait ? { yield_ms: wait } : {}) };
}
