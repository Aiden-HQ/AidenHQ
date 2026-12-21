import { z } from "zod";
import type { HostApi } from "./module.ts";
import type { Cursor, Item, Page, SourceDecl } from "./source.ts";
import { feedDoorbell, feedPage, raiseNotices, readTool, sourceGap, splitFeed, toolObject, type SourceImpl } from "./source-module.ts";

// A chat account's source over its adapter's update feed (`<service>_updates`, `_wait`, `_notices`, `_history`), as telegram and
// whatsapp read theirs: the whole queue is the live walk (a token cursor the kernel commits, which the adapter takes as its
// acknowledgement), and a history read pages through the adapter's `_history`. The module keeps what is its own: the update shapes,
// what each becomes (`map`, which also reads `held` rows before a delete), and how a history walk opens.

/** What a `<service>_history` page answers: the updates, the page to ask next, a wait the walk asks, and the ranges it could not read. */
export const HistoryAnswer = z.object({
  updates: z.array(z.unknown()),
  next_page: z.string().optional(),
  yield_ms: z.number().int().min(0).optional(),
  lost: z.array(z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }), why: z.string() })).optional(),
});
export type HistoryAnswer = z.infer<typeof HistoryAnswer>;

type Window = { since: string; until: string; page?: string };
/** One call of the adapter's history tool: the window, plus `more`. */
type HistoryRead = <T extends z.ZodType = typeof HistoryAnswer>(more?: Record<string, unknown>, schema?: T) => Promise<z.infer<T>>;

export function feedSource<U, S = undefined>(o: {
  /** The vault connection the adapter is read through, and its tool prefix (`<service>_updates`, ...). */
  connection: string;
  service: string;
  decl: SourceDecl;
  /** The features the one scope serves, by name (kept for modules written before `streams`). */
  requiredBy?: string[];
  /** The streams of `decl` the one scope serves: it runs while a module declares any of them in `feeds`. */
  streams?: string[];
  now: () => Date;
  /** The shape of one update of the feed. */
  update: z.ZodType<U>;
  /** The chat table's key column: a chat's row goes out once a page, as one chat's updates come in runs. */
  chat: string;
  /** A gap marker's `from` (null: unknown), or undefined for any other update. Read on the live walk only. */
  gap: (u: U) => string | null | undefined;
  /** Read once per fetch, handed to `history` and `map`. */
  state?: (ctx: HostApi) => Promise<S>;
  /** A history walk's first read, when it differs from a plain one (a plan of the chats to walk). */
  opening?: (read: HistoryRead, state: S) => Promise<HistoryAnswer>;
  map: (ctx: HostApi, updates: U[], at: { at: string; history: boolean }, state: S) => Promise<Item[]>;
}): SourceImpl {
  const tool = (name: string) => `${o.service}_${name}`;
  // A page's items, a chat's row only once: updates of one chat come in runs.
  async function page(ctx: HostApi, records: unknown[], history: boolean, state: S): Promise<{ items: Item[]; invalid?: { ref: string; why: string }[] }> {
    const feed = splitFeed(records, o.update, tool(history ? "history" : "updates"));
    if (!history) {
      // The adapter's gap markers: what its feed could not prove is owed (core owes from its own coverage, or the earliest `from` named here).
      const marks = feed.ok.map(o.gap).filter((g) => g !== undefined);
      const froms = marks.filter((g) => g !== null);
      if (marks.length) await sourceGap(ctx, froms.length ? { from: new Date(Math.min(...froms.map(Date.parse))) } : {});
    }
    const sent = new Map<string, string>();
    const items = (await o.map(ctx, feed.ok, { at: o.now().toISOString(), history }, state)).filter((i) => {
      if (i.table !== "chat") return true;
      const row = JSON.stringify(i.row);
      const key = String(i.row?.[o.chat]);
      const was = sent.get(key);
      sent.set(key, row);
      return was !== row;
    });
    return { items, ...(feed.invalid.length ? { invalid: feed.invalid } : {}) };
  }
  return {
    decl: o.decl,
    async scopes() {
      return [{ scope: "chats", retire: "keep", requiredBy: o.streams ? o.streams.map((s) => `@feeds:${s}`) : (o.requiredBy ?? []) }];
    },
    // The whole queue is the live walk: what it holds from before the connect is older than the connect time, so it is stored as baseline and
    // never posted. A dead cursor restarts from the queue's start, the same token.
    async start(): Promise<Cursor> {
      return { kind: "token", token: "0" };
    },
    // The doorbell: a live pass as soon as the adapter queues an update (the pass reads it through the feed, as every pass does).
    listen: (_at, ctx) => feedDoorbell(ctx, o.connection, tool("wait")),
    async fetch(_at, from, mode, _state, ctx): Promise<Page> {
      // The owner's notices (a session the vendor ended) are raised on every read, a history walk's included.
      await raiseNotices(ctx, o.connection, tool("notices"));
      const state = await (o.state?.(ctx) ?? Promise.resolve(undefined as S)); // as: with no `state`, S is undefined
      if (mode === "history") {
        if (!("until" in from)) throw new Error("a history read names a window");
        const w: Window = from;
        const read: HistoryRead = async <T extends z.ZodType>(more: Record<string, unknown> = {}, schema?: T) =>
          (schema ?? HistoryAnswer).parse(toolObject(tool("history"), await readTool(ctx, o.connection, tool("history"), { since: w.since, until: w.until, ...more }))) as z.infer<T>; // as: with no schema T is the default's type
        const h = w.page === undefined && o.opening ? await o.opening(read, state) : await read(w.page === undefined ? {} : { page: w.page });
        const done = h.next_page === undefined;
        // A walk waits on its own clock (`yieldMs`: a chat's flood wait or retry), never the account's: live reads go on.
        // What a walk read back carries no queue number: the feed's record shape is kept with a place of zero.
        return { ...(await page(ctx, h.updates.map((u) => ({ seq: 0, ...(u as object) /* as: an update is an object */ })), true, state)), done, ...(done ? {} : { next: { kind: "token", token: "0", page: h.next_page } }), ...(h.yield_ms ? { yieldMs: h.yield_ms } : {}), ...(h.lost?.length ? { lost: h.lost } : {}) };
      }
      if (!("token" in from)) throw new Error("a live walk reads from a token");
      const f = await feedPage(ctx, o.connection, tool("updates"), from.token);
      return { ...(await page(ctx, f.updates, false, state)), done: !f.full, next: { kind: "token", token: f.next } };
    },
  };
}
