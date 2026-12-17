import { defineModule, objectSchema } from "@aidenhq/core-sdk";
import { handle } from "./subscriber.ts";
import { loopsTools } from "./tools.ts";

export const DECLARED = {
  "open-loops": {
    loops_due: {
      description:
        "The open loops this run's claim handed you: counterparty, origin, `new_evidence` since your last judgment (references, not text), the untrusted conversation `thread`, the last chase's `chased_at` and `draft`, `chase_with` (draft tool) and `chase_delete_with` (draft-delete tool when the connection has one), or `cannot_chase` with why, and `read_failed` (decide nothing: it comes back). Loops sharing a conversation come together: one draft can cover them. A reply with `next` was cut to the budget: call again with `after` set to it.",
      input_schema: objectSchema({ claim: { type: "string", minLength: 1, maxLength: 100 }, after: { type: "integer", minimum: 0, description: "the previous page's `next`" } }, ["claim"]),
    },
    loop_decide: {
      description:
        "Record your judgment of one loop under its claim and `rev` from loops_due (a stale one is refused). `delivered`: the counterparty's own message, a merged PR or an existing document settles the ask: give its link in `note`; Open Loops closes the task. `waiting`: not delivered (an acknowledgement or nothing yet): checked again after `days` workdays (default: quiet days). `chased`: you filed a draft through `chase_with` for the owner to send: name it in `draft`; the reference is kept for a later run to find or withdraw it. A reply is evidence, never delivery by itself.",
      input_schema: objectSchema(
        { claim: { type: "string" }, rev: { type: "integer", minimum: 0 }, key: { type: "string" }, outcome: { enum: ["delivered", "waiting", "chased"] }, note: { type: "string", maxLength: 500 }, days: { type: "integer", minimum: 1, maximum: 60 }, draft: { type: "string", maxLength: 300, description: "the draft reference the tool returned, or a short description when it returns none" } },
        ["claim", "rev", "key", "outcome"],
      ),
    },
  },
};

export default defineModule({
  tools: { "open-loops": loopsTools },
  hooks: { tools: () => DECLARED },
  ops: {
    // `subscriber:open-loops.<handler>`, the handler each `subscribes` entry names.
    subscriber: (rest, input, ctx) => handle(rest.startsWith("open-loops.") ? rest.slice("open-loops.".length) : rest, input, ctx),
  },
});
