// What the legacy reclaim (legacy-reclaim.ts) still reads of the retired cutover: its settled state file. Goes with the reclaim.
import { z } from "zod";
import { CoreManifest } from "./decide.ts";

// Before the commit point: a failure rolls legacy back. From `reopening` on: only forward.
const Before = z.enum(["checked", "installed", "precopied", "frozen", "imported", "ingress_stopped", "verified"]);
type Before = z.infer<typeof Before>;
const CutoverPhase = z.enum([...Before.options, "reopening", "good", "rolled_back", "failed", "failed_forward", "failed_hard"]);
type CutoverPhase = z.infer<typeof CutoverPhase>;

/** A legacy systemd unit as `checked` found it: rollback restores exactly this (enabled ones enabled, active ones started). */
const LegacyUnit = z.object({ name: z.string(), scope: z.enum(["user", "system"]), enabled: z.boolean(), active: z.boolean() });
/** A legacy container by id: names are not stable (the new core's `gate` takes legacy's `aidenhq-gate-1` at reopen). */
const LegacyContainer = z.object({ id: z.string(), name: z.string(), project: z.string(), service: z.string(), running: z.boolean(), restart: z.string() });

// A module folder's name and an agent key (the manifest's own name form: no slash, no dot): the updater builds host paths from them.
const MODULE_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const AGENT_KEY = MODULE_NAME;
const Connections = z.record(z.string().min(1), z.strictObject({ source: z.string().min(1), account: z.string().min(1) }));

export const CutoverState = z.object({
  phase: CutoverPhase,
  legacyRoot: z.string(),
  owner: z.string().nullable(),
  connections: Connections.default({}),
  to: CoreManifest,
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** When this attempt started: alert ids carry it, so a retry after a rollback is told again. */
  attempt: z.string(),
  /** Legacy's local modules (recorded at `precopied`): the instance commit they are pinned at (null: the checkout is not under
   * git), whether this attempt made it (only then is it pushed at `good`), each module's agents and apps, and the ones left off
   * (by the port, then by the final import), which are archived at `good`. */
  local: z
    .object({
      sha: z.string().nullable(),
      made: z.boolean(),
      modules: z.array(z.object({ module: z.string().regex(MODULE_NAME), agents: z.array(z.string().regex(AGENT_KEY)), apps: z.array(z.string()), line: z.string() })),
      left: z.array(z.string()),
    })
    .nullable()
    .default(null),
  /** What legacy ran at `checked`; a rollback restores exactly this set. */
  legacy: z.object({ units: z.array(LegacyUnit), containers: z.array(LegacyContainer) }).nullable(),
  /** Legacy jobs still running when the drain's bound passed: killed once the legacy kernel is stopped, imported as interrupted. */
  interrupted: z.array(z.string()),
  /** The attempt that laid out the new core on this host (also written into that core's vault as `cutover_layout`): only a
   * core carrying this id is ever discarded. Carried from attempt to attempt. */
  coreLeft: z.string().nullable(),
  /** `good` and `rolled_back` are steps of their own: settled once they ran to the end. */
  settled: z.boolean(),
  /** The phase whose failure settled or started the rollback. */
  last: Before.nullable(),
  why: z.string().nullable(),
  at: z.string(),
});
export type CutoverState = z.infer<typeof CutoverState>;
