import { resultText } from "../tool-text/index.ts";
import {
  agentRuns,
  appCode,
  checkResult,
  codePush,
  codeSession,
  filingGate,
  gitCache,
  githubPulls,
  gitTokenGate,
  installCodeTools,
  launcherClient,
  localChanges,
  openPrFacts,
  ownerTickets,
  pinChange,
  PublishArgs,
  publishRefusal,
  readTools,
  repoRefusal,
  runCheck,
  sandboxRoutes,
  securityPrsOpen,
  startPrebuilder,
  startReconciler,
  stopSandbox,
  verifyReceipt,
} from "../sandbox/index.ts";
import { boxAppSessions } from "./app-sessions.ts";
import { bindCheckFns, bindLocalRepoFns } from "./checks.ts";
import { startCiRunners } from "./ci-runners.ts";
import { appNeed, appState, bindAppSetup, scopeNeed } from "./github-app.ts";
import { bindCodeHostFns, bindCreateCheckFn, bindRepairFn, moduleFacts, publicationRecorder, reviewModelsFrom, reviewTargetsFrom, securityPrsFrom, securityPrsKnown, shipMarkersFor } from "./codehost.ts";

// The code part: the computers, code sessions, pushes, checks and CI runners the core composes when it is handed them (the
// kernel always is), so a core that runs none never loads the sandbox.
export const codePart = {
  agentRuns,
  appCode,
  appNeed,
  appState,
  bindAppSetup,
  bindCheckFns,
  bindCodeHostFns,
  bindCreateCheckFn,
  bindLocalRepoFns,
  bindRepairFn,
  boxAppSessions,
  checkResult,
  codePush,
  codeSession,
  filingGate,
  gitCache,
  githubPulls,
  gitTokenGate,
  installCodeTools,
  launcherClient,
  localChanges,
  moduleFacts,
  openPrFacts,
  ownerTickets,
  pinChange,
  PublishArgs,
  publicationRecorder,
  publishRefusal,
  readTools,
  repoRefusal,
  resultText,
  reviewModelsFrom,
  reviewTargetsFrom,
  runCheck,
  sandboxRoutes,
  securityPrsFrom,
  securityPrsKnown,
  securityPrsOpen,
  shipMarkersFor,
  scopeNeed,
  startCiRunners,
  startPrebuilder,
  startReconciler,
  stopSandbox,
  verifyReceipt,
};
export type CodePart = typeof codePart;

export { launcherApps, launcherClient, launcherJobs, runCanary } from "../sandbox/index.ts";
export { boxAppSessions, type BoxAppSessions } from "./app-sessions.ts";
export { bindCheckFns, bindLocalRepoFns, recipeOf, type Checks } from "./checks.ts";
export { moduleFacts, reviewModelsFrom, reviewTargetsFrom, securityPrsFrom, securityPrsKnown, shipMarkersFor } from "./codehost.ts";
export { computersOpts, installApps, listedRepos, provisionInstanceRepo, repoSettings, type SandboxOpts } from "./computers.ts";
export { githubCodeHost } from "../sandbox/index.ts";
export { appNeed, appState, bindAppSetup, scopeNeed } from "./github-app.ts";
