// aidenhq-updater: the host program outside the kernel that verifies releases and runs each upgrade as a locked, resumable
// state machine (plan p7 Tasks 2-6). It imports only zod and core/src/kinds (`updater-standalone`).
export { CoreManifest, FORMAT, Phase, UpdaterState, chooseRelease, compareCore, dumpDue, inNightWindow, next, preflight, resumeAction, settled, type Sizes, type StepResult } from "./decide.ts";
export { Refused, fetchPublished, github, verifyManifest, type NeedsSelfUpdate, type ReleaseRun, type ReleaseSource, type VerifyCtx } from "./manifest.ts";
export { EXIT_RESTART, Restart, archKey, repair, replaceBinary, resume, runUpgrade, type Host, type RunOpts } from "./run.ts";
export { Busy, STATE_DIR, cutoverStore, fileStore, holdLock, nodeFs, withLock, type Alert, type CutoverStore, type Fs, type StateStore } from "./state.ts";
export { HEADER, INTERNAL_NETWORK, PROJECT, Paths, UID, adapterVolume, adaptersOf, appOriginOf, originOf, provisionPlan, renderCompose, type Exposure, type Front } from "./compose.ts";
export { parseFront, renderFrontCaddy } from "./caddy.ts";
export { adapterLine, adapterPlans, type AdapterFacts, type AdapterPlan } from "./adapters-plan.ts";
export { CI_NET_ENV, dockerHost, exec, type DockerHostOpts, type Exec, type Result } from "./host.ts";
export { RUNSC_ARGS, buildCacheCeilingGb, mergeDaemon } from "./daemon.ts";
export { applyExposure, applyRoutes, chooseDefault, exposureStore, recoverExposure, switchExposure, type ExposureOps, type HostFacts, type Switch } from "./exposure.ts";
export { checked, publicIPv4Problem, renderCaddy, renderCloudflared, signinHost, tunnelHosts } from "./caddy.ts";
export { hostProbe, verifyRoute, type Probe, type Reply, type RouteResult } from "./route.ts";
export { Config, createApi, serveSocket, type Available, type ApiDeps, type ConfigResult, type LastRun } from "./api.ts";
export { applyConfig, configStore, DEFAULTS, type ApplyDeps, type StoredConfig } from "./config.ts";
export { composeServices, createHealth, publicPing, startHealth, type HealthDeps } from "./health.ts";
export { Connections, CutoverPhase, CutoverState, KEPT_UNITS, LEGACY_UNITS, checkedProblems, cutoverResume, cutoverSettled, cutoverStep, isLegacyUnit, unknownUnits, ciRunnerCounts, ciRunnersValue, type CutoverResult, type LegacyContainer, type LegacyUnit, type Resume } from "./decide-cutover.ts";
export { DRAIN_MS, cutover, cutoverCli, cutoverDryRun, type CutoverDeps, type CutoverOpts } from "./cutover.ts";
export { LAYOUT_MARK, cutoverCore, cutoverPaths, type CoreSide, type CoreSideDeps, type CutoverPaths } from "./cutover-core.ts";
export { FreezeStatus, OPEN_SQL, QUIESCE_SQL, RESET_SQL, TERMINATE_SQL, WRITABLE_SESSION, legacyHost, type LegacyHost, type LegacyMounts, type LegacyRecord, type WarehouseAccess } from "./legacy-host.ts";
export { install, type InstallDeps, type InstallFlags } from "./install.ts";
export { seedFiles } from "./seed.ts";
export { volumeOwners } from "./module-services.ts";
export { carryServices, serviceLine, servicePlans, type ServicePlan } from "./services-carry.ts";
export { VAULT_SERVICE, hostSetup, type Roots } from "./setup.ts";
