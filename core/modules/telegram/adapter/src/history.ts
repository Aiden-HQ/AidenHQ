// The first backfill, gently: the last 30 days of the chats a person would call conversations (private chats and small groups with
// activity in the window; broadcast channels and big supergroups are left to live ingest), one chat at a time, a page of 100 messages and a
// pause between pages. The walk's position is the `page` the source keeps in its cursor, so a restart resumes and no table is kept here.
import { z } from "zod";
import type { Ingest } from "./ingest.js";
import { TdError, type TdClient } from "./td.js";
import type * as Td from "./tdlib-types.js";
import type { Update } from "./updates.js";

const PAGE = 100;
const PAUSE_MS = 5_000;
/** A supergroup this big is a community, not a conversation. */
export const SMALL_GROUP = 200;

const Walk = z.strictObject({ ids: z.array(z.number()), i: z.number().int(), from: z.number().int(), stalls: z.number().int() });
export type HistoryArgs = { since: string; until: string; page?: string };
export type HistoryPage = { updates: Update[]; next_page?: string; pause_ms?: number; rate_limited_ms?: number };

/** Chats with a message in the window that are small enough to be conversations, newest activity first. */
async function plan(td: TdClient, since: number, excluded: { has(id: number): boolean }): Promise<number[]> {
  const found = new Map<number, number>();
  for (const list of [{ _: "chatListMain" }, { _: "chatListArchive" }]) {
    for (;;) {
      try {
        await td.invoke({ _: "loadChats", chat_list: list, limit: 100 });
      } catch (err) {
        if (err instanceof TdError && err.code === 404) break; // every chat of the list is loaded
        throw err;
      }
    }
    for (const id of (await td.invoke<Td.chats>({ _: "getChats", chat_list: list, limit: 100_000 })).chat_ids) {
      const c = await td.invoke<Td.chat>({ _: "getChat", chat_id: id });
      const at = c.last_message?.date ?? 0;
      if (excluded.has(id) || c.type._ === "chatTypeSecret" || at < since) continue;
      if (c.type._ === "chatTypeSupergroup") {
        const g = await td.invoke<Td.supergroup>({ _: "getSupergroup", supergroup_id: c.type.supergroup_id });
        if (g.is_channel || g.member_count > SMALL_GROUP) continue;
      }
      found.set(id, at);
    }
  }
  return [...found].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

export async function historyPage(o: { td: TdClient; ingest: Ingest; excluded: { has(id: number): boolean }; args: HistoryArgs }): Promise<HistoryPage> {
  const { td, ingest, args } = o;
  const since = Date.parse(args.since) / 1000;
  const until = Date.parse(args.until) / 1000;
  try {
    const w = args.page === undefined ? { ids: await plan(td, since, o.excluded), i: 0, from: 0, stalls: 0 } : Walk.parse(JSON.parse(args.page));
    const id = w.ids[w.i];
    if (id === undefined) return { updates: [] };
    const at = (next: Partial<z.infer<typeof Walk>>, updates: Update[]): HistoryPage => ({ updates, next_page: JSON.stringify({ ...w, ...next }), pause_ms: PAUSE_MS });
    if (args.page === undefined) return at({}, []);
    // TDLib answers a page from its local copy first, often with only the chat's last message: a page with nothing older is asked once more before the chat is done.
    const got = (await td.invoke<Td.messages>({ _: "getChatHistory", chat_id: id, from_message_id: w.from, offset: 0, limit: PAGE, only_local: false })).messages.filter((m): m is Td.message => !!m && (w.from === 0 || m.id < w.from));
    const next = (i: number) => ({ i, from: 0, stalls: 0 });
    if (!got.length) return w.stalls > 0 ? at(next(w.i + 1), []) : at({ stalls: 1 }, []);
    const updates: Update[] = [];
    for (const m of got.sort((a, b) => a.id - b.id)) {
      if (m.date >= since && m.date < until) {
        const up = await ingest.message(m);
        if (up) updates.push(up);
      }
    }
    // A chat ends where its history leaves the window.
    return at(got.some((m) => m.date < since) ? next(w.i + 1) : { from: Math.min(...got.map((m) => m.id)), stalls: 0 }, updates);
  } catch (err) {
    if (err instanceof TdError && err.retryAfterS !== undefined) return { updates: [], rate_limited_ms: err.retryAfterS * 1000 };
    throw err;
  }
}
