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
        case "whatsapp_updates":
          return feed.page(Number(args.after), Number(args.limit));
        case "whatsapp_notices":
          return { notices: v.notices };
        default:
          throw new Error(`the synthetic adapter has no tool ${tool}`);
      }
    },
  };
  return v;
}
