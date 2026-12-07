import { defineModule, z } from "@aidenhq/core-sdk";
import { handle } from "./subscriber.ts";
import { checkArgs, shipTools, validateSettings } from "./tools.ts";

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const REPO = { type: "string", description: "owner/name, or `defaults` for the entry every repo without its own takes" };

const DECLARED = {
  ship: {
    ship_config: { description: "What Ship is set to: the raw setting, its problems, the presets, the fleet repos it works without an entry, whether it is paused, and each listed repo's effective settings.", input_schema: obj({}) },
    ship_status: { description: "Ship's status: whether it is paused and the PRs on hold or stopped with their reasons ({ repo? } narrows to one repo).", input_schema: obj({ repo: { type: "string" } }) },
    ship_configure: {
      description:
        "Change Ship's settings in one reviewed settings change: { repo, change } where change is a preset name (cautious or full), a map of the fields to change (caps and tiers field by field), or null to drop the entry; and/or { paused } for the kill switch. A change that loosens anything (more merging, more fixing, higher caps, a repo added, resuming) is the owner's own save on the Ship page. On the owner's Ship page it only proposes.",
      input_schema: obj({ repo: REPO, change: {}, paused: { type: "boolean" }, settings: { type: "object", description: "set by Ship's check" }, base: { type: "object", description: "set by Ship's check" } }),
    },
    ship_quiet: { description: "The quiet pull requests the daily duty acts on: `nudge` (quiet for the repo's quiet_pr_days, never nudged) and `close` (nudged and quiet for as many days again).", input_schema: obj({}) },
    ship_quiet_done: { description: "Record that you posted a quiet PR's nudge or closed it.", input_schema: obj({ repo: { type: "string" }, number: { type: "integer" }, action: { enum: ["nudged", "closed"] } }, ["repo", "number", "action"]) },
  },
};

export default defineModule({
  tools: { ship: shipTools },
  hooks: { tools: () => DECLARED, args: checkArgs, validate: validateSettings },
  ops: {
    // `subscriber:ship.<handler>`, the handler the `subscribes` entry names.
    subscriber: (rest, input, ctx) => handle(rest.startsWith("ship.") ? rest.slice("ship.".length) : rest, input, ctx),
    // Adoption rows for the code host's `codehost:facts` (the merge queue and the push gate read who owns a PR).
    ship: async (rest, _input, ctx) => {
      if (rest !== "adoptions") throw new Error(`ship has no op ${rest}`);
      const { rows } = await ctx.db.query("select repo, number, state, via, head, generation from adoptions where state <> 'closed'");
      return z.array(z.record(z.string(), z.unknown())).parse(rows);
    },
  },
});
