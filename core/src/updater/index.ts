// aidenhq-updater: the host program outside the kernel that verifies releases and runs each upgrade as a locked, resumable
// state machine (plan p7 Tasks 2-6). It imports only zod and core/src/kinds (`updater-standalone`).
export { CoreManifest, FORMAT, NIGHT_RETRIES, Phase, RETRY_BACKOFF_MS, Retries, UpdaterState, chooseRelease, compareCore, dumpDue, inNightWindow, next, nightFiling, preflight, pullOnlyFailure, resumeAction, retryDue, settled, type Retry, type Sizes, type StepResult } from "./decide.ts";
export { RateLimited, Refused, fetchPublished, github, verifyManifest, type ReleaseRun, type ReleaseSource, type VerifyCtx } from "./manifest.ts";
export { EXIT_RESTART, Restart, archKey, repair, replaceBinary, resume, runUpgrade, type Host, type RunOpts } from "./run.ts";
export { Busy, STATE_DIR, cutoverStore, fileStore, withLock, type Alert, type Fs } from "./state.ts";
export { HEADER, INTERNAL_NETWORK, PROJECT, Paths, UID, adaptersOf, originOf, provisionPlan, renderCompose, type Exposure, type Front } from "./compose.ts";
export { renderFrontCaddy } from "./caddy.ts";
export { adapterLine, adapterPlans, type AdapterFacts, type AdapterPlan } from "./adapters-plan.ts";
export { CI_NET_ENV, CommandFailed, buildCachePruneFile, dockerHost, exec, failure, outputTail, readBuildCachePrune, reason, type BuildCachePrune, type DockerHostOpts, type Exec, type Result } from "./host.ts";
export { buildCacheCeilingGb, mergeDaemon } from "./daemon.ts";
export { ancestorSshSession, applyExposure, applyRoutes, chooseDefault, exposureStore, recoverExposure, sshTunnel, switchExposure, syncFirewall, type ExposureOps, type Switch } from "./exposure.ts";
export { checked, publicIPv4Problem, renderCaddy, renderCloudflared, tunnelHosts } from "./caddy.ts";
export { verifyRoute, type Probe, type Reply } from "./route.ts";
export { Config, createApi, RestartUnknown, serveSocket, type Available, type ApiDeps } from "./api.ts";
export { applyConfig, configStore, DEFAULTS } from "./config.ts";
export { composeServices, createHealth, publicPing, startHealth, type HealthDeps } from "./health.ts";
export { GRAFANA_TOKEN_MS, ensureGrafanaToken, startGrafanaToken, type GrafanaTokenDeps } from "./grafana-token.ts";
export { HOST_METRICS_MS, TEXTFILE_VOLUME, renderContainers, renderUnits, startHostMetrics, textfileDir, writeAtomic, writeHostMetrics, type DockerDfCache, type HostMetricsDeps } from "./host-metrics.ts";
export { Connections, CutoverPhase, CutoverState, KEPT_UNITS, LEGACY_UNITS, checkedProblems, checkpointRefusal, cutoverResume, cutoverSettled, cutoverStep, isLegacyUnit, unknownUnits, ciRunnerCounts, ciRunnersValue, type CutoverResult, type LegacyContainer, type LegacyUnit, type Resume } from "./decide-cutover.ts";
export { CLAIMED_MS, DRAIN_MS, afterGood, cutover, cutoverCli, cutoverDryRun, type CutoverDeps, type CutoverOpts } from "./cutover.ts";
export { LAYOUT_MARK, cutoverCore, cutoverPaths, type CoreSide, type CoreSideDeps, type CutoverPaths } from "./cutover-core.ts";
export { FreezeStatus, OPEN_SQL, PC_RESET_SH, QUIESCE_SQL, RESET_SQL, TERMINATE_SQL, WRITABLE_SESSION, legacyHost, type LegacyHost, type LegacyMounts, type LegacyRecord, type WarehouseAccess } from "./legacy-host.ts";
export { appendInstallLog, INSTALL_LOG, install, type InstallDeps, type InstallFlags } from "./install.ts";
export { SelfUpdated } from "./wire.ts";
export { seedFiles } from "./seed.ts";
export { moduleVolume, volumeOwners } from "./module-services.ts";
export { carryServices, serviceLine, servicePlans, type ServicePlan } from "./services-carry.ts";
export { hostSetup } from "./setup.ts";
