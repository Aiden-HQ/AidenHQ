import { effectKey } from "../engine/index.ts";
import { SandboxId } from "../kinds/index.ts";

export {
  codeStatus,
  desiredRun,
  MAX_RELAUNCHES,
  queuedExpiryMs,
  sandboxStep,
  stopGraceMs,
  type CodeStatus,
  type Completion,
  type DesiredRow,
  type ItemOwner,
  type RowState,
  type SandboxEffect,
  type SandboxEvent,
  type SandboxState,
  type StopReason,
  type Synthesized,
} from "./decide.ts";

export { verifySandboxToken, type SandboxCaller } from "./token.ts";
export { codeHostFor, githubCodeHost, localCodeHost, repoScope, type CodeHost } from "./codehost.ts";
export { gitCache, type GitCache } from "./git.ts";
export { type GatewayDeps } from "./gateway.ts";
export { readTools, type ReadTool, type ReadTools } from "./tools.ts";
export { launcherApps } from "./apps.ts";
export { sandboxRoutes, type SandboxDeps, type SandboxRoute } from "./listener.ts";

// Stable across retries, contract successors and every restart: it comes from the work item and the step, never the run.
export const sandboxIdOf = (workItem: string, step: string): SandboxId => SandboxId.parse(`sbx_${effectKey(workItem, step).slice(0, 24)}`);
