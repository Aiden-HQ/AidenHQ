import { defineModule, z } from "@aidenhq/core-sdk";
import { readApproved } from "./codehost.ts";
import { effective } from "./settings.ts";
import { handle, readConfig } from "./subscriber.ts";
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
    // The push gate's question (`codehost:facts`, kernel-routed to every module providing publish_facts): the adoption on
    // this branch as the code host's Ship type, or nothing when Ship does not hold it.
    "codehost": async (rest, input, ctx) => {
      if (rest !== "facts") throw new Error(`ship has no op codehost:${rest}`);
      const q = z.object({ repo: z.string(), branch: z.string(), task: z.string().optional(), open: z.array(z.object({ number: z.number(), repo: z.string() })).default([]) }).parse(input);
      const r = (await ctx.db.query("select number, generation, head, head_ref, state, held_why, task from adoptions where repo = $1 and head_ref = $2 and state <> 'closed'", [q.repo.toLowerCase(), q.branch])).rows[0];
      if (!r) return {};
      // The push lands on every open PR of the branch: Ship vouches only when its adoption is the only one.
      if (q.open.some((p) => p.number !== Number(r.number) || p.repo.toLowerCase() !== q.repo.toLowerCase())) return {};
      // The kill switch stops pushes too, read live: work filed before the pause doesn't land while it holds.
      const paused = z.object({ ship_paused: z.object({ value: z.unknown() }).optional() }).parse(await ctx.host("settings.read", { keys: ["ship_paused"] })).ship_paused?.value === true;
      let hold: { kind: string; reason?: string } | undefined = !q.task ? { kind: "no-task", reason: "the push names no task" } : paused ? { kind: "paused", reason: "Ship is paused" } : r.state === "active" ? undefined : { kind: String(r.state), ...(r.held_why ? { reason: String(r.held_why) } : {}) };
      // An approved PR keeps the head its reviewer signed off, whatever was filed before the approval came: read live, as the pause is.
      // Read only when nothing else holds it, and only for a push that names a task (a push without one is refused anyway).
      if (!hold && q.task) {
        const cfg = await readConfig(ctx);
        if (effective(cfg.raw, q.repo, cfg.fleet)?.approved === "hold" && (await readApproved(ctx, q.repo, Number(r.number)))) hold = { kind: "approved", reason: "a person approved this PR: Ship doesn't push to it (approved: hold)" };
      }
      // The tasks Ship filed for this adoption's current generation, and the task that opened a fleet PR: a push from any other
      // task is refused by the gate, and so is every push while none is known yet (fail closed).
      const fixes = (await ctx.db.query("select task from fixes where repo = $1 and number = $2 and generation = $3 and task is not null", [q.repo.toLowerCase(), r.number, r.generation])).rows.map((x) => String(x.task));
      const filed = typeof r.task === "string" ? [r.task, ...fixes] : fixes;
      return { ship: { ...(q.task ? { task: q.task } : {}), filedOn: filed, number: Number(r.number), generation: Number(r.generation), expected: String(r.head), head: String(r.head), headRef: String(r.head_ref), branch: q.branch, current: Number(r.generation), ...(hold ? { hold } : {}) } };
    },
  },
});
