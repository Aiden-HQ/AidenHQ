import { defineModule, objectSchema } from "@aidenhq/core-sdk";
import { handle } from "./subscriber.ts";
import { loopsTools } from "./tools.ts";

export const DECLARED = {
  "open-loops": {
    loops_due: {
      description:
        "The open loops this run's claim handed you: counterparty, origin, `new_evidence` since your last judgment (references, not text), the untrusted `thread`, the last chase's `chased_at` and stored `draft` (`null` with `draft_untracked` when the chase predates stored references), `chase_with` and `chase_delete_with` (when the connection can delete), or `cannot_chase` with why, and `read_failed` (decide nothing: it comes back). A loop whose task closed while an earlier draft was still pending comes back with `closed: true` and the same `draft` (`chase_delete_with` when the connection can delete): withdraw it (delete it with `chase_delete_with` where you can; otherwise comment on the task if it is still open or notify the owner that an orphaned draft may remain), then decide with `draft_withdrawn: true`; the row stays reachable until you do. Loops sharing a conversation come together: one draft can cover them. A reply with `next` was cut to the budget: call again with `after` set to it.",
      input_schema: objectSchema({ claim: { type: "string", minLength: 1, maxLength: 100 }, after: { type: "integer", minimum: 0, description: "the previous page's `next`" } }, ["claim"]),
    },
    loop_decide: {
      description:
        "Record your judgment of one loop under its claim and `rev` from loops_due (stale is refused). `delivered`: the counterparty's own message, a merged PR or an existing document settles the ask: give its link in `note`; the task closes. A still-pending draft's reference is kept and comes back on the closed loop to withdraw. `waiting`: not delivered (an acknowledgement or nothing yet): rechecked after `days` workdays. `chased`: you filed a draft through `chase_with`: name it in `draft`; the reference is kept to find or withdraw it. `draft_withdrawn: true` when the earlier draft is no longer pending (deleted, flagged, or sent): clears the reference and re-chases loops sharing it. A loop with `closed: true` is settled only by confirming its draft withdrawn; anything else is refused. `task`: the loop's task number when another loop shares its key. A reply is evidence, never delivery.",
      input_schema: objectSchema(
        { claim: { type: "string" }, rev: { type: "integer", minimum: 0 }, key: { type: "string" }, outcome: { enum: ["delivered", "waiting", "chased"] }, note: { type: "string", maxLength: 500 }, days: { type: "integer", minimum: 1, maximum: 60 }, draft: { type: "string", maxLength: 300, description: "the draft reference the tool returned, or a short description when it returns none" }, draft_withdrawn: { type: "boolean", description: "true when the earlier draft is no longer pending (deleted, flagged for discard, or already sent): clears its stored reference and re-chases loops sharing it" }, task: { type: "integer", minimum: 1, description: "the loop's task number, when another loop shares its key" } },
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
