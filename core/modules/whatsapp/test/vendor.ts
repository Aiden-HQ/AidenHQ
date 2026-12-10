// A synthetic adapter: the real update queue (`updateFeed`, in memory) behind `whatsapp_updates`, and notices.
import { UPDATES_TABLE, updateFeed } from "@aidenhq/core-sdk/adapter";
import { DatabaseSync } from "node:sqlite";
import { scenario, T0 } from "./scenario.ts";

export { T0 };
type Obj = Record<string, unknown>;

export function whatsappVendor() {
  const db = new DatabaseSync(":memory:");
  db.exec(UPDATES_TABLE);
  const feed = updateFeed(db);
  for (const f of scenario) if (f.phase === "pre") feed.push(f.u);
  /** What the adapter retained of the link-time history sync, which a history read serves by time. */
  const retained: Obj[] = scenario.filter((f) => f.phase === "pre").map((f) => f.u);
  const v = {
    retained,
    lost: new Array<{ from: string; to: string; why: string }>(),
    /** An answer the walk gets once instead of its items (the session's sync is not done: it waits). */
    waitOnce: undefined as number | undefined, // as: a typed absent value
    reads: new Array<{ since: string; until: string; page?: string }>(),
    gap: (from: string | null = null) => void feed.push({ kind: "gap", from }),
    push: (u: Obj) => void feed.push(u),
    /** The adapter's own queue file, for a test to put a corrupt row in. */
    db,
    notices: new Array<Obj>(),
    /** Everything that arrives after the connect. */
    live() {
      for (const f of scenario) if (f.phase === "live") feed.push(f.u);
    },
    answer(tool: string, args: Obj): unknown {
      switch (tool) {
        case "whatsapp_updates":
          return feed.page(Number(args.after), Number(args.limit));
        case "whatsapp_history": {
          v.reads.push({ since: String(args.since), until: String(args.until), ...(args.page === undefined ? {} : { page: String(args.page) }) });
          if (v.waitOnce !== undefined) {
            const ms = v.waitOnce;
            v.waitOnce = undefined;
            return { updates: [], next_page: "{}", yield_ms: ms };
          }
          return { updates: retained.filter((u) => String(u.at) >= String(args.since) && String(u.at) <= String(args.until)), ...(v.lost.length ? { lost: v.lost } : {}) };
        }
        case "whatsapp_notices":
          return { notices: v.notices };
        default:
          throw new Error(`the synthetic adapter has no tool ${tool}`);
      }
    },
  };
  return v;
}
