// A synthetic adapter: the real update queue (`updateFeed`, in memory) behind `telegram_updates`, scripted history pages and notices.
import { UPDATES_TABLE, updateFeed } from "@aidenhq/core-sdk/adapter";
import { DatabaseSync } from "node:sqlite";
import { scenario, T0 } from "./scenario.ts";

export { T0 };
type Obj = Record<string, unknown>;

export function telegramVendor(pageSize = 2) {
  const db = new DatabaseSync(":memory:");
  db.exec(UPDATES_TABLE);
  const feed = updateFeed(db);
  const history: Obj[] = scenario.filter((f) => f.phase === "history").map((f) => f.u);
  for (const f of scenario) if (f.phase === "pre") feed.push(f.u);
  const v = {
    /** The adapter's own queue file, for a test to put a corrupt row in. */
    db,
    notices: new Array<Obj>(),
    /** What the adapter's history read holds beyond the backfill (messages it can read back by time), and what it answers instead of pages. */
    history,
    /** The member chats the adapter names to the source, and the selection the source asked the walk to read. */
    chats: [{ id: "7", type: "dm", muted: false }, { id: "8", type: "group", muted: true }, { id: "9", type: "channel", muted: true }],
    selected: undefined as string[] | undefined, // as: a typed absent value
    lost: new Array<{ from: string; to: string; why: string }>(),
    /** A page the walk answers once with a wait instead of its items. */
    yieldOnce: undefined as number | undefined, // as: a typed absent value
    /** Every history read the source asked for, by its window. */
    reads: new Array<{ since: string; until: string; page?: string }>(),
    /** Everything that arrives after the connect. */
    live() {
      for (const f of scenario) if (f.phase === "live") feed.push(f.u);
    },
    /** What the adapter's feed announces when it cannot prove a stretch. */
    gap: (from: string | null = null) => void feed.push({ kind: "gap", from }),
    push: (u: Obj) => void feed.push(u),
    answer(tool: string, args: Obj): unknown {
      switch (tool) {
        case "telegram_updates":
          return feed.page(Number(args.after), Number(args.limit));
        case "telegram_notices":
          return { notices: v.notices };
        case "telegram_history": {
          const read = { since: String(args.since), until: String(args.until), ...(args.page === undefined ? {} : { page: String(args.page) }) };
          if (args.plan === true) return { updates: [], chats: v.chats };
          if (Array.isArray(args.chats)) v.selected = args.chats.map(String);
          v.reads.push(read);
          if (v.yieldOnce !== undefined) {
            const ms = v.yieldOnce;
            v.yieldOnce = undefined;
            return { updates: [], next_page: args.page ?? "0", yield_ms: ms };
          }
          // The first call plans (nothing yet), each next one returns a page of what the window holds.
          const from = args.page === undefined ? undefined : Number(args.page);
          const inWindow = history.filter((u) => String(u.at) >= read.since && String(u.at) <= read.until);
          if (from === undefined) return { updates: [], next_page: "0" };
          const got = inWindow.slice(from, from + pageSize);
          const more = from + got.length < inWindow.length;
          return { updates: got, ...(more ? { next_page: String(from + got.length) } : v.lost.length ? { lost: v.lost } : {}) };
        }
        default:
          throw new Error(`the synthetic adapter has no tool ${tool}`);
      }
    },
  };
  return v;
}
