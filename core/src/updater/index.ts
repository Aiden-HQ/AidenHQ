// aidenhq-updater: the host program outside the kernel that verifies releases and runs each upgrade as a locked, resumable
// state machine (plan p7 Tasks 2-6). It imports only zod and core/src/kinds (`updater-standalone`).
export { CoreManifest, untrustedImage, FORMAT, Retries, UpdaterState, compareCore, runningOf, retryAfter, settled } from "./decide.ts";
export { InFlight } from "./decide.ts"; // test seam: the telemetry contract's in-flight phases are pinned equal to the updater's
export { Refused } from "./manifest.ts";
export { github, readChannel, RateLimited } from "./manifest.ts"; // test seam: updater tests drive the GitHub source's deadlines, retries and rate limits with a fake fetch
export { verifySigned, SIGSTORE_ROOT, SIGNER_ISSUER, SIGNER_SAN, type Trust } from "./signed.ts"; // test seam: signed.test.ts drives the Sigstore check on a real bundle with its own identity policy
export { installedUpdater } from "./dev-build.ts"; // test seam: dev-deploy tests resolve the installed updater against fake signed and plain distro files
export { KEEP, POINTER, adopt, generationIn, listGenerations, newGeneration, publish, retained, sweep } from "./dumps.ts"; // test seam: dump-generations.test.ts drives the generation list on plain folders
export { Restart, archKey, repair, rerunPath, rerunSelf, resume, runUpgrade, type Host } from "./run.ts";
export { AppsStopped } from "./run.ts"; // test seam: updater tests drive a package failure that leaves app boxes stopped through runUpgrade
export { Alert, Busy, STATE_DIR, fileStore, withLock, type Incident, type StateStore } from "./state.ts";
export { chainStore } from "./state.ts"; // test seam: the update-chain flows give the in-process updater its chain.json over the test's files
export { Paths, masterKeyFile, provisionPlan } from "./compose.ts";
export { renderCompose, type Exposure } from "./compose.ts"; // test seam: the real-Docker worker-boundary test needs a custom compose project and launcher: false, which wire() does not offer
export { renderCaddy } from "./caddy.ts"; // test seam: updater tests render Caddyfiles directly
export { restorableRoles, ROLES_SQL } from "./host.ts";
export { dockerHost, exec, type Exec } from "./host.ts"; // test seam: real-Docker worker-boundary test and the updater tests drive the host and exec directly
export { Config, RestartUnknown, createApi, type ConfigResult } from "./api.ts";
export { type Available } from "./api.ts"; // test seam: updater API tests name the availability port
export { install } from "./install.ts";
export { SelfUpdated, wire } from "./wire.ts";
export { pendingSelfUpdateStore, resumePending } from "./pending.ts"; // test seam: the self-update resume flow drives its durable record through the real state machine with a fake host
export { neededImages, volumeOwners } from "./module-services.ts";
export { planCompose, type ComposeDoc, type Service } from "./compose.ts";
export { ownerVerb } from "./verbs.ts";
export { hostReadings } from "./telemetry-host.ts"; // test seam: host health tests drive the hourly probe with fake Docker and disk readings
export { containerHealth } from "./host-metrics.ts"; // test seam: host health tests read Docker's inspect output directly
export { inFlight } from "./overdue.ts"; // test seam: host health tests judge a stalled phase directly
export { launcherRules, syncLauncherRules } from "./launcher-firewall.ts"; // test seam: the ufw rules for the launcher's listeners are checked against a fake ufw
