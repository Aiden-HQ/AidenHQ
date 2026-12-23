import { defineModule, pushedSource, sourceOps } from "@aidenhq/core-sdk";
import { listen } from "./listen.ts";
import { onLooked } from "./look-up.ts";
import { onNote } from "./note.ts";
import { declared, handlers } from "./tools.ts";
import { onDue } from "./work.ts";

const sources = sourceOps({ calls: pushedSource({ decl: { name: "calls", tables: [], cursor: "token", historyDays: 0, everyMs: 0 }, listen: async () => {} }) });

export default defineModule({
  tools: { calls: handlers },
  hooks: { tools: declared },
  ops: {
    // The listener keeps its own rows, so it takes the whole host rather than a source's narrow listen context.
    source: (rest, input, ctx) => (rest === "calls.listen" ? listen(ctx) : sources(rest, input, ctx)),
    subscriber: (rest, input, ctx) => {
      if (rest === "calls.on_due") return onDue(input, ctx);
      if (rest === "calls.on_note") return onNote(input, ctx);
      if (rest === "calls.on_looked") return onLooked(input, ctx);
      throw new Error(`calls has no subscriber ${rest}`);
    },
  },
});
