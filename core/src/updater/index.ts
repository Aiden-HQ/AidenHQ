// aidenhq-updater: the host program outside the kernel that verifies releases and runs each upgrade as a locked, resumable
// state machine (plan p7 Tasks 2-6). It imports only zod and core/src/kinds (`updater-standalone`).
export { CoreManifest, FORMAT, Phase, UpdaterState, chooseRelease, compareCore, dumpDue, inNightWindow, next, preflight, resumeAction, settled, type Sizes, type StepResult } from "./decide.ts";
export { Refused, fetchPublished, github, verifyManifest, type NeedsSelfUpdate, type ReleaseRun, type ReleaseSource, type VerifyCtx } from "./manifest.ts";
export { EXIT_RESTART, Restart, archKey, repair, replaceBinary, resume, runUpgrade, type Host, type RunOpts } from "./run.ts";
export { Busy, STATE_DIR, fileStore, nodeFs, withLock, type Alert, type Fs, type StateStore } from "./state.ts";
