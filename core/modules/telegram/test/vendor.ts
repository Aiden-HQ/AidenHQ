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
  const history = scenario.filter((f) => f.phase === "history").map((f) => f.u);
  for (const f of scenario) if (f.phase === "pre") feed.push(f.u);
  const v = {
    /** The adapter's own queue file, for a test to put a corrupt row in. */
    db,
    notices: new Array<Obj>(),
    /** Everything that arrives after the connect. */
    live() {
      for (const f of scenario) if (f.phase === "live") feed.push(f.u);
    },
    answer(tool: string, args: Obj): unknown {
      switch (tool) {
        case "telegram_updates":
          return feed.page(Number(args.after), Number(args.limit));
        case "telegram_notices":
          return { notices: v.notices };
        case "telegram_history": {
          // The first call plans (nothing yet), each next one returns a page of one chat's history.
          const from = args.page === undefined ? undefined : Number(args.page);
          if (from === undefined) return { updates: [], next_page: "0" };
          const got = history.slice(from, from + pageSize);
          return { updates: got, ...(from + got.length < history.length ? { next_page: String(from + got.length) } : {}) };
        }
        default:
          throw new Error(`the synthetic adapter has no tool ${tool}`);
      }
    },
  };
  return v;
}
