// The kernel's lifecycle (plan p7, Task 1): the entries the release image runs, the reopen gate, the drain on SIGTERM and the
// AI review of an update. The updater (outside the kernel) drives these through `aidenhq <entry>`.
export { drain, DRAIN_MS } from "./drain.ts";
export { migrationsDir, runKernel, runMigrate } from "./kernel.ts";
export { createLifecycle, mountLifecycle, packagedSchema, probeReady, recordOpen, type Lifecycle } from "./open.ts";
export { reviewUpdate, type OwnerNotice, type RefusedUpdate, type Refusals, type UpdateReviewer, type UpdateTarget } from "./review.ts";
export { createUpdateLoop, deployPort, socketCall, startUpdateLoop, UpdaterStatus, updaterClient, type FullClient, type UpdateLoopDeps } from "./updater-client.ts";
export { createUpdateReviewer, githubDiff, type UpdateReviewerDeps } from "./update-reviewer.ts";
export { ownerNotice, refusedUpdate, retryRefusedUpdate, socketClient, startUpdates, updateRefusals, UPDATER_SOCKET } from "./updates.ts";
export { runProvision } from "./provision.ts";
export { adapterAt } from "./adapters.ts";
export { runReset, runSetupLink } from "./links.ts";
export { kernelFacts } from "./facts.ts";
