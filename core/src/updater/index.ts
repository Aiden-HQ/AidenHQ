// aidenhq-updater: the host program outside the kernel that verifies releases and runs each upgrade as a locked, resumable
// state machine (plan p7 Tasks 2-6). It imports only zod and core/src/kinds (`updater-standalone`).
export { CoreManifest, FORMAT, Phase, UpdaterState, chooseRelease, compareCore, dumpDue, inNightWindow, next, preflight, resumeAction, settled, type Sizes, type StepResult } from "./decide.ts";
export { Refused, fetchPublished, github, verifyManifest, type NeedsSelfUpdate, type ReleaseRun, type ReleaseSource, type VerifyCtx } from "./manifest.ts";
export { EXIT_RESTART, Restart, archKey, repair, replaceBinary, resume, runUpgrade, type Host, type RunOpts } from "./run.ts";
export { Busy, STATE_DIR, fileStore, nodeFs, withLock, type Alert, type Fs, type StateStore } from "./state.ts";
export { HEADER, INTERNAL_NETWORK, PROJECT, Paths, UID, appOriginOf, originOf, provisionPlan, renderCompose, type Exposure } from "./compose.ts";
export { dockerHost, exec, type DockerHostOpts, type Exec, type Result } from "./host.ts";
export { RUNSC_ARGS, mergeDaemon } from "./daemon.ts";
export { applyExposure, chooseDefault, exposureStore, publicIPv4Problem, recoverExposure, renderCaddy, renderCloudflared, signinHost, switchExposure, type ExposureOps, type HostFacts, type Switch } from "./exposure.ts";
export { hostProbe, verifyRoute, type Probe, type Reply, type RouteResult } from "./route.ts";
export { Config, createApi, serveSocket, type Available, type ApiDeps, type ConfigResult, type LastRun } from "./api.ts";
export { applyConfig, configStore, DEFAULTS, type ApplyDeps, type StoredConfig } from "./config.ts";
export { createHealth, publicPing, startHealth, type HealthDeps } from "./health.ts";
export { install, type InstallDeps, type InstallFlags } from "./install.ts";
export { seedFiles } from "./seed.ts";
