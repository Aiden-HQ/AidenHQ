import { z } from "zod";
import { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { importIdentity } from "./identity.ts";
import { leave, LEFT_BEHIND, listed as listItem, twice } from "./idmap.ts";
import type { LegacySources } from "./legacy.ts";
import type { Counts, DumpSchema, ExtraCtx, ImportReport, ImportStep, ModuleImports, Stage, StepCtx } from "./step.ts";
import type { Settings } from "../settings/index.ts";
import type { WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";
import { importBoard, importMarkers, importMemoryFiles, importProjects } from "./board.ts";
import { grantsFinal, modelsTail, pausesFinal, schedulesFinal, organisationTail, settingsFinal, teamsFinal, agentOverridesFinal } from "./settings.ts";
import { spendFinal } from "./spend.ts";
import { pgDumpSchema, warehousePre, warehouseTail } from "./warehouse.ts";
import { TASK_STEPS } from "./tasks.ts";
import { importObligations } from "./effects.ts";
import { openGate } from "./finish.ts";
import { carryIngest, readerPositions, sourceScopes } from "./cursors.ts";
import { importModuleStores } from "./modules.ts";
import { localModulesFinal, localModulesTask } from "./local-modules.ts";
import { importPairings } from "./pairings.ts";
import { eventsTail, routingTail } from "./events.ts";
import { importRuns } from "./runs.ts";
import { importVault } from "./vault.ts";
import { importCredentials } from "./credentials.ts";
import { importSelfHosted } from "./self-hosted.ts";
import { importApps } from "./apps.ts";
import { archiveTail } from "./archive.ts";

// The import steps, in order within each stage: identity and agents before the tasks that name them, history before
// the obligations that act on it.
export const identityStep: ImportStep = { name: "identity", stage: "final", must: true, run: importIdentity };
export const pairingsStep: ImportStep = { name: "pairings", stage: "final", run: importPairings };
// A migrated install is an existing setup: Home never shows it Get started (or its recommended first teammate), and the
// routines a new install runs once after setup are not owed (legacy ran its own).
const onboardedStep: ImportStep = {
  name: "onboarded",
  stage: "final",
  run: async (ctx) => {
    await ctx.store.pool.query("update core.workspaces set onboarded_at = coalesce(onboarded_at, $2) where id = $1", [ctx.ws, ctx.now()]);
    return { legacy: 1, imported: 1, dropped: {} };
  },
};
// In order within each stage: the owner and projects before the agents and tasks that name them; settings, grants and
// spend after them (they read agents and tasks through the idmap); markers, memory and Board state on imported tasks.
export const STEPS: ImportStep[] = [
  { name: "warehouse", stage: "pre", run: (ctx) => warehousePre(ctx, ctx.dumpSchema) },
  identityStep,
  pairingsStep,
  onboardedStep,
  { name: "projects", stage: "final", run: importProjects },
  // The instance's local modules load before anything maps legacy agents and tasks onto theirs.
  { name: "local_modules", stage: "final", run: localModulesFinal },
  // The team members are agents before the agents step maps the legacy ones.
  { name: "teams", stage: "final", run: teamsFinal },
  { name: "agent_overrides", stage: "final", run: agentOverridesFinal },
  ...TASK_STEPS,
  // After the tasks step, which keeps legacy task numbers.
  { name: "local_modules_task", stage: "final", run: localModulesTask },
  { name: "settings", stage: "final", must: true, run: settingsFinal },
  { name: "grants", stage: "final", must: true, run: grantsFinal },
  { name: "pauses", stage: "final", must: true, run: pausesFinal },
  { name: "schedules", stage: "final", must: true, run: schedulesFinal },
  { name: "spend", stage: "final", run: spendFinal },
  { name: "markers", stage: "final", run: importMarkers },
  { name: "memory", stage: "final", run: importMemoryFiles },
  { name: "board", stage: "final", run: importBoard },
  // Run history: the bulk while legacy is frozen, the runs that finished since at the tail.
  { name: "runs", stage: "final", run: importRuns },
  { name: "warehouse", stage: "tail", run: (ctx) => warehouseTail(ctx, ctx.dumpSchema) },
  // The event tail, then what reads it: claims and their lines, reader offsets, approved scopes; then the owed work.
  { name: "events", stage: "tail", must: true, run: eventsTail },
  { name: "routing", stage: "tail", run: routingTail },
  { name: "readers", stage: "tail", must: true, run: readerPositions },
  { name: "scopes", stage: "tail", run: sourceScopes },
  { name: "modules", stage: "tail", run: importModuleStores },
  // A connection whose legacy source schema held rows was ingesting: it ends bulk-on so its warehouse scopes run.
  { name: "ingest", stage: "tail", run: carryIngest },
  { name: "runs", stage: "tail", run: importRuns },
  { name: "vault", stage: "tail", must: true, run: importVault },
  // The chosen organisation first: its shared clients go into the vault, then the credentials carry the owner's own over them.
  { name: "organisation", stage: "tail", run: organisationTail },
  { name: "credentials", stage: "tail", must: true, run: importCredentials },
  // After the credentials: the new core takes a model provider only once its sign-in is there.
  { name: "models", stage: "tail", must: true, run: modelsTail },
  // Legacy's self-hosted Primer: the connection points at the release's own Primer, signed in with the token its server seeds.
  { name: "self-hosted", stage: "tail", run: importSelfHosted },
  // After `modules`: the apps platform's import has put each app's own Access-list default in first.
  // Must: it takes away the app roles legacy no longer honoured.
  { name: "apps", stage: "tail", must: true, run: importApps },
  { name: "obligations", stage: "tail", run: importObligations },
  // Last before reopen: agents that start then find the move still open, and wait on it instead of asking a chat.
  { name: "gate", stage: "tail", run: openGate },
  { name: "archive", stage: "tail", run: archiveTail },
];

const Workspace = z.object({ id: WorkspaceId });
const Listed = z.object({ kind: z.string(), ref: z.string(), why: z.string() });

/**
 * Runs one stage of the legacy import. Every write is an upsert keyed through `cutover.idmap`, so a stage that runs
 * again changes nothing; `pre` runs while legacy is live and reads only the warehouse, `final` and `tail` read the
 * stopped state (plan Decision 4).
 */
export async function importLegacy(store: Store, owner: Store, src: LegacySources, stage: Stage, o: { now(): Date; settings: Settings; dumpSchema?: DumpSchema; ownerEmail?: string; only?: string[]; work?: WorkDeps; writes?: Writes; modules?: ModuleImports; connections?: Record<string, { source: string; account: string }>; left?: { ref: string; why: string }[] } & ExtraCtx): Promise<ImportReport> {
  const ws = await owner.tx(async (tx) => {
    const { rows } = await tx.query("select id from core.workspaces");
    if (rows.length !== 1) throw new Error(`the import needs exactly one workspace, found ${rows.length}`);
    return Workspace.parse(rows[0]).id;
  });
  const run = await owner.tx(async (tx) => z.string().parse((await tx.query("insert into cutover.runs (workspace_id, stage) values ($1, $2) returning id", [ws, stage])).rows[0]?.id));
  const counts: Record<string, Counts> = {};
  // `only` re-runs named steps (after a fix to one of them); every step is idempotent, so the rest stay as they were.
  const ctx: StepCtx = { store, owner, ws, src, stage, now: o.now, dumpSchema: o.dumpSchema ?? pgDumpSchema, settings: o.settings, ...(o.ownerEmail === undefined ? {} : { ownerEmail: o.ownerEmail }), ...(o.work ? { work: o.work } : {}), ...(o.writes ? { writes: o.writes } : {}), ...(o.modules ? { modules: o.modules } : {}), ...(o.connections ? { connections: o.connections } : {}), ...(o.runnerLogs ? { runnerLogs: o.runnerLogs } : {}), ...(o.legacyVault ? { legacyVault: o.legacyVault } : {}), ...(o.vault ? { vault: o.vault } : {}), ...(o.credentials ? { credentials: o.credentials } : {}), ...(o.appHost ? { appHost: o.appHost } : {}), ...(o.ciRunners ? { ciRunners: o.ciRunners } : {}), ...(o.localPins ? { localPins: o.localPins } : {}), ...(o.archived ? { archived: o.archived } : {}) };
  if (o.left)
    await owner.tx(async (tx) => {
      await tx.query("delete from cutover.report where workspace_id = $1 and kind = $2 and starts_with(ref, 'copy: ')", [ws, LEFT_BEHIND]);
      for (const l of o.left ?? []) await leave(tx, ws, stage, l.ref, l.why);
    });
  for (const step of STEPS.filter((s) => s.stage === stage && (!o.only || o.only.includes(s.name)))) {
    const ref = `${stage}.${step.name}`;
    // An attachment's row stays: its task is carried, so a run of the step again does not read the file again.
    await owner.tx((tx) => tx.query("delete from cutover.report where workspace_id = $1 and kind = $2 and (ref = $3 or starts_with(ref, $3 || ': ')) and ref not like '% attachment %'", [ws, LEFT_BEHIND, ref]));
    try {
      counts[step.name] = await twice(() => step.run(ctx));
    } catch (e) {
      if (step.must) throw e;
      counts[step.name] = { legacy: 0, imported: 0, dropped: {} };
      await owner.tx((tx) => leave(tx, ws, stage, ref, e));
    }
  }
  return owner.tx(async (tx) => {
    await tx.query("update cutover.runs set ended_at = now(), counts = $3 where workspace_id = $1 and id = $2", [ws, run, JSON.stringify(counts)]);
    // Every skip is in the report, with how many rows it left out, whether or not the step listed each row itself. A step run
    // again replaces its own.
    for (const [step, c] of Object.entries(counts)) {
      await tx.query("delete from cutover.report where workspace_id = $1 and kind = 'skipped' and starts_with(ref, $2)", [ws, `${stage}.${step}: `]);
      for (const [why, n] of Object.entries(c.dropped)) if (n > 0) await listItem(tx, ws, stage, { kind: "skipped", ref: `${stage}.${step}: ${why}`, why: `${n} legacy row${n === 1 ? "" : "s"} not carried` });
    }
    const listed = (await tx.query("select kind, ref, why from cutover.report where workspace_id = $1 and stage = $2 and kind <> 'verify' order by kind, ref", [ws, stage])).rows.map((r) => Listed.parse(r));
    return { stage, counts, listed };
  });
}
