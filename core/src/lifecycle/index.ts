// The kernel's lifecycle (plan p7, Task 1): the entries the release image runs, the reopen gate, the drain on SIGTERM and the
// AI review of an update. The updater (outside the kernel) drives these through `aidenhq <entry>`.
export { drain, forgetDrain, markDrain } from "./drain.ts";
export { kernelRunDir, libraryCredential, libraryFetch, migrationsDir, runKernel, runMigrate } from "./kernel.ts";
export { watchKernel } from "./watchdog.ts";
export { createLifecycle, moduleMigrations, mountLifecycle, packagedSchema, probeReady, recordOpen } from "./open.ts";
export { reviewUpdate, type OwnerNotice, type RefusedUpdate, type Refusals, type UpdateTarget } from "./review.ts";
export { CheckDeferred, createUpdateLoop, httpCall, PLATFORM_MANAGED, PRODUCT_REPO, updaterClient, type Deployed, type FullClient } from "./updater-client.ts";
export { createUpdateReviewer, githubDiff } from "./update-reviewer.ts";
export { ownerNotice, ownerUpdates, refusedUpdate, startUpdates, updateRefusals } from "./updates.ts";
export { upgradeProblems } from "./problems.ts";
export { HOUR_KIND, errorRow, hourEvents, startHealthTelemetry, tableName } from "./telemetry-health.ts";
export { startTelemetry, type PrivacyState } from "./telemetry.ts";
export { runCause } from "./telemetry-runs.ts";
export { startBoardHealth } from "./telemetry-board.ts";
export { reportProblems } from "./telemetry-report.ts";
export { checkNextRelease, checkPinDrift, checkRefusedModules, type AddedModule, type NextRelease } from "./module-compat.ts";
export { runProvision } from "./provision.ts";
export { runReset, runSetupLink, withVault } from "./links.ts";
export { runKeyWraps, runOpenWraps, runServerRewrap } from "./key-wraps.ts";
export { bootStages, kernelFacts, upgradeVector, type VectorDb, type VectorRow } from "./kernel.ts";
export { bundledManifests, modulesDir, seedSettings } from "./seed-settings.ts";
