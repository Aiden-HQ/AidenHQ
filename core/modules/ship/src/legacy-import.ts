// Ship's cutover import (phase 8 Task 7): the legacy service kept one record per adoption in state.json (only a hold is
// stored there; working, waiting, queued and merged were derived from the PR's live state). Each record becomes an
// `adoptions` row, so a stop or hold the owner set and a PR still being worked survive the cutover.
import { legacyImport, z } from "@aidenhq/core-sdk";

export const SHIP_STATE = "data/modules/ship/ship/state.json";

const Record = z.object({
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  number: z.number().int().min(1),
  generation: z.number().int().min(1).catch(1),
  trigger: z.object({ kind: z.string(), actor: z.string().optional() }).catchall(z.unknown()),
  task: z.string().optional(),
  owner: z.object({ kind: z.string(), task: z.string().optional() }).catchall(z.unknown()).optional(),
  hold: z.object({ kind: z.enum(["stalled", "handed_back", "stopped"]), reason: z.string().optional() }).catchall(z.unknown()).nullable().catch(null),
});
const State = z.object({ records: z.record(z.string(), Record).default({}) });

/** The new `via` of a legacy trigger: `all` is the repo's hand-everything-off setting (a bump from Dependabot included). */
function via(kind: string, actor: string): "label" | "comment" | "task" | "dependabot" {
  if (kind === "fleet") return "task";
  if (kind === "comment" || kind === "tool") return "comment";
  return actor.toLowerCase().startsWith("dependabot") ? "dependabot" : "label";
}

export default legacyImport("ship", async (run) => {
  const text = run.file(SHIP_STATE);
  const records = Object.values(text ? State.parse(JSON.parse(text)).records : {});
  for (const r of records) {
    const actor = r.trigger.actor ?? "";
    // The task that opened the PR is the owner's task of a fleet PR; any other record's `task` is a hold's task, which the new Ship files itself.
    const opener = r.owner?.kind === "task" ? r.owner.task : !r.owner && r.trigger.kind === "fleet" ? r.task : undefined;
    const state = r.hold === null ? "active" : r.hold.kind === "stopped" ? "stopped" : "held";
    // `head` was never stored: "" is what the new Ship reads as unknown, and its first round on the PR sets head, branch and fork from the code host.
    await run.db.query(
      `insert into adoptions (repo, number, state, via, head, generation, handed_by, held_why, task) values ($1, $2, $3, $4, '', $5, $6, $7, $8) on conflict (repo, number) do nothing`,
      [r.repo.toLowerCase(), r.number, state, via(r.trigger.kind, actor), r.generation, actor && !actor.toLowerCase().endsWith("[bot]") ? actor : null, state === "held" ? (r.hold?.reason ?? null) : null, (opener && run.idmap.tasks[opener]) || null],
    );
  }
  return {
    counts: { adoptions: records.length },
    dropped: [{ table: "adoption.derived", why: "the hold's time and onChange flag, the trigger's event, the owner's login and the hold task are history the new Ship rebuilds from the code host's events; its wakes, rounds and merge asks start at zero on the next head" }],
  };
});
