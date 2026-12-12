import { githubDoubtFacts, settleDoubts } from "./doubts.ts";
import { repairOwnerProfile } from "./profile-repair.ts";
import { importBody } from "./resume.ts";
import { retireImports } from "./retire-imports.ts";
export { census, storeCensus, owedIn, type Archived, type Owed } from "./census.ts";
export { archiveLegacy, ArchiveOut } from "./archive.ts";
export { pickOwner, type LegacyAccount } from "./decide.ts";
export { JSON_STATE, LEGACY_RELEASE, STORE_PREFIXES, STORES } from "./map.ts";

export type { Counts, DumpSchema, ImportReport, Stage, StepCtx } from "./step.ts";
export { pgDumpSchema, warehouseDiff } from "./warehouse.ts";
export { TASK_STEPS } from "./tasks.ts";
export { agentOverridesFinal, teamsFinal } from "./settings.ts";
export { importBody } from "./resume.ts";
export { importObligations } from "./effects.ts";
export { eventsTail, routingTail } from "./events.ts";
export { NO_CONSUMER, readerPositions, sourceScopes } from "./cursors.ts";
export { hostImports, importModuleStores, legacyImportOp } from "./modules.ts";
export { askKernel, controlSocket, credentialsCheck, ImportRequest, runStage, serveCutover, signinCheck, type ControlDeps } from "./control.ts";
export { EDITED_NOTES, stageCopy } from "./copy.ts";
export { accountsLive, openGate, postReport } from "./finish.ts";
export { githubDoubtFacts, settleDoubts, type DoubtFacts, type PullFact, type PullState } from "./doubts.ts";
export type { CredentialsPort, ModuleImports } from "./step.ts";

export { translateOffset } from "./decide.ts";
export { checkLegacy, connectionsFor } from "./check.ts";
export { CarriedStates, hostCredentials } from "./credentials.ts";
export { ADAPTER_ACCOUNT, BUILTIN_ACCOUNT, Connections, deriveConnections, readConnections } from "./connections.ts";
export { RUN_DAYS, transcript } from "./runs.ts";
export { LEGACY_VAPID } from "./vault.ts";
export { APP_HOST_ENV, AppHost, AppsAnswer, appHostOf, appsPlan, legacyApps, manifestApps, planLine } from "./apps.ts";
export { instanceAtHead, localLine, localManifests, localModulesFinal, localModulesTask, portLocalModules, type LocalModule } from "./local-modules.ts";
export { instanceDir, legacyOffered, newInCore } from "./settings.ts";
export { verifyImport, writeVerifyReport } from "./verify.ts";
export { identityStep, importLegacy, pairingsStep, STEPS } from "./import.ts";
export { connectionHostOf, connectionsPlan } from "./connections-plan.ts";
export { repairOwnerProfile } from "./profile-repair.ts";

/** The cutover's pieces a running kernel keeps (`startCore`'s `parts.cutover`): imported writes' bodies, settling carried deliveries and pending writes, and the owner profile repair. */
export const cutoverPart = { importBody, settleDoubts, githubDoubtFacts, repairOwnerProfile, retireImports };
export type CutoverPart = typeof cutoverPart;
