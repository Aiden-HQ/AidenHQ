import { z } from "zod";
import { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { importIdentity } from "./identity.ts";
import type { LegacySources } from "./legacy.ts";
import type { Counts, DumpSchema, ImportReport, ImportStep, ModuleImports, Stage } from "./step.ts";
import type { Settings } from "../settings/index.ts";
import type { WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";
import { importBoard, importMarkers, importMemoryFiles, importProjects } from "./board.ts";
import { grantsFinal, pausesFinal, schedulesFinal, settingsFinal } from "./settings.ts";
import { spendFinal } from "./spend.ts";
import { pgDumpSchema, warehousePre, warehouseTail } from "./warehouse.ts";
import { TASK_STEPS } from "./tasks.ts";
import { importObligations } from "./effects.ts";
import { readerPositions, sourceScopes } from "./cursors.ts";
import { importModuleStores } from "./modules.ts";
import { importPairings } from "./pairings.ts";
import { eventsTail, routingTail } from "./events.ts";
import { importRuns } from "./runs.ts";
import { importVault } from "./vault.ts";
import type { ExtraCtx } from "./step.ts";

export { census, owedIn, type Census, type Owed, type Unclassified } from "./census.ts";
export { checkRelease, pickOwner, taskStatus, type LegacyAccount } from "./decide.ts";
export { LEGACY_RELEASE, STORES, TOOL_RENAMES, type Fate } from "./map.ts";
export type { LegacySources } from "./legacy.ts";
export type { Counts, DumpSchema, ImportReport, ImportStep, Stage, StepCtx } from "./step.ts";
export { pgDumpSchema, warehouseDiff } from "./warehouse.ts";
export { TASK_STEPS } from "./tasks.ts";
export { importBody } from "./resume.ts";
export { importObligations } from "./effects.ts";
export { eventsTail, routingTail } from "./events.ts";
export { readerPositions, sourceScopes } from "./cursors.ts";
export { hostImports, importModuleStores, legacyImportOp, registerLegacyImport } from "./modules.ts";
export { askKernel, CONTROL_SOCKET, ImportRequest, runStage, serveCutover, signinCheck, type ControlDeps } from "./control.ts";
export { stageCopy } from "./copy.ts";
export { accountsLive, postReport } from "./finish.ts";
export type { ModuleImports } from "./step.ts";
export { importSourceState, type SourceScopeState, type SourceState } from "./cursors.ts";
export { translateOffset, type SeqMap } from "./decide.ts";
export { checkLegacy, Connections, eventConnections, legacyRelease, readConnections } from "./check.ts";
export { importRuns, JOB_STATES, RUN_DAYS, runCutoff, transcript } from "./runs.ts";
export { importVault, LEGACY_VAPID } from "./vault.ts";
export { verifyImport, writeVerifyReport, type VerifyCheck, type VerifyDeps, type VerifyReport } from "./verify.ts";


// The import steps, in order within each stage: identity and agents before the tasks that name them, history before
// the obligations that act on it.
export const identityStep: ImportStep = { name: "identity", stage: "final", run: importIdentity };
export const pairingsStep: ImportStep = { name: "pairings", stage: "final", run: importPairings };
// In order within each stage: the owner and projects before the agents and tasks that name them; settings, grants and
// spend after them (they read agents and tasks through the idmap); markers, memory and Board state on imported tasks.
const STEPS: ImportStep[] = [
  { name: "warehouse", stage: "pre", run: (ctx) => warehousePre(ctx, ctx.dumpSchema) },
  identityStep,
  pairingsStep,
  { name: "projects", stage: "final", run: importProjects },
  ...TASK_STEPS,
  { name: "settings", stage: "final", run: settingsFinal },
  { name: "grants", stage: "final", run: grantsFinal },
  { name: "pauses", stage: "final", run: pausesFinal },
  { name: "schedules", stage: "final", run: schedulesFinal },
  { name: "spend", stage: "final", run: spendFinal },
  { name: "markers", stage: "final", run: importMarkers },
  { name: "memory", stage: "final", run: importMemoryFiles },
  { name: "board", stage: "final", run: importBoard },
  // Run history: the bulk while legacy is frozen, the runs that finished since at the tail.
  { name: "runs", stage: "final", run: importRuns },
  { name: "warehouse", stage: "tail", run: (ctx) => warehouseTail(ctx, ctx.dumpSchema) },
  // The event tail, then what reads it: claims and their lines, reader offsets, approved scopes; then the owed work.
  { name: "events", stage: "tail", run: eventsTail },
  { name: "routing", stage: "tail", run: routingTail },
  { name: "readers", stage: "tail", run: readerPositions },
  { name: "scopes", stage: "tail", run: sourceScopes },
  { name: "modules", stage: "tail", run: importModuleStores },
  { name: "runs", stage: "tail", run: importRuns },
  { name: "vault", stage: "tail", run: importVault },
  { name: "obligations", stage: "tail", run: importObligations },
];

const Workspace = z.object({ id: WorkspaceId });
const Listed = z.object({ kind: z.string(), ref: z.string(), why: z.string() });

/**
 * Runs one stage of the legacy import. Every write is an upsert keyed through `cutover.idmap`, so a stage that runs
 * again changes nothing; `pre` runs while legacy is live and reads only the warehouse, `final` and `tail` read the
 * stopped state (plan Decision 4).
 */
export async function importLegacy(store: Store, owner: Store, src: LegacySources, stage: Stage, o: { now(): Date; settings: Settings; dumpSchema?: DumpSchema; ownerEmail?: string; only?: string[]; work?: WorkDeps; writes?: Writes; modules?: ModuleImports; connections?: Record<string, { source: string; account: string }> } & ExtraCtx): Promise<ImportReport> {
  const ws = await owner.tx(async (tx) => {
    const { rows } = await tx.query("select id from core.workspaces");
    if (rows.length !== 1) throw new Error(`the import needs exactly one workspace, found ${rows.length}`);
    return Workspace.parse(rows[0]).id;
  });
  const run = await owner.tx(async (tx) => z.string().parse((await tx.query("insert into cutover.runs (workspace_id, stage) values ($1, $2) returning id", [ws, stage])).rows[0]?.id));
  const counts: Record<string, Counts> = {};
  // `only` re-runs named steps (after a fix to one of them); every step is idempotent, so the rest stay as they were.
  for (const step of STEPS.filter((s) => s.stage === stage && (!o.only || o.only.includes(s.name))))
    counts[step.name] = await step.run({ store, owner, ws, src, stage, now: o.now, dumpSchema: o.dumpSchema ?? pgDumpSchema, settings: o.settings, ...(o.ownerEmail === undefined ? {} : { ownerEmail: o.ownerEmail }), ...(o.work ? { work: o.work } : {}), ...(o.writes ? { writes: o.writes } : {}), ...(o.modules ? { modules: o.modules } : {}), ...(o.connections ? { connections: o.connections } : {}), ...(o.runnerLogs ? { runnerLogs: o.runnerLogs } : {}), ...(o.legacyVault ? { legacyVault: o.legacyVault } : {}), ...(o.vault ? { vault: o.vault } : {}) });
  return owner.tx(async (tx) => {
    await tx.query("update cutover.runs set ended_at = now(), counts = $3 where workspace_id = $1 and id = $2", [ws, run, JSON.stringify(counts)]);
    const listed = (await tx.query("select kind, ref, why from cutover.report where workspace_id = $1 and stage = $2 and kind <> 'verify' order by kind, ref", [ws, stage])).rows.map((r) => Listed.parse(r));
    return { stage, counts, listed };
  });
}
