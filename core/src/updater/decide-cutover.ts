// What the legacy reclaim (legacy-reclaim.ts) and the legacy host's leftovers (legacy-host.ts) still read of the retired cutover:
// its settled state file and the legacy host's facts. Goes with the reclaim.
import { z } from "zod";
import { CoreManifest } from "./decide.ts";

// Before the commit point: a failure rolls legacy back. From `reopening` on: only forward.
const Before = z.enum(["checked", "installed", "precopied", "frozen", "imported", "ingress_stopped", "verified"]);
type Before = z.infer<typeof Before>;
const CutoverPhase = z.enum([...Before.options, "reopening", "good", "rolled_back", "failed", "failed_forward", "failed_hard"]);
type CutoverPhase = z.infer<typeof CutoverPhase>;

/** A legacy systemd unit as `checked` found it: rollback restores exactly this (enabled ones enabled, active ones started). */
export const LegacyUnit = z.object({ name: z.string(), scope: z.enum(["user", "system"]), enabled: z.boolean(), active: z.boolean() });
export type LegacyUnit = z.infer<typeof LegacyUnit>;
/** A legacy container by id: names are not stable (the new core's `gate` takes legacy's `aidenhq-gate-1` at reopen). */
export const LegacyContainer = z.object({ id: z.string(), name: z.string(), project: z.string(), service: z.string(), running: z.boolean(), restart: z.string() });
export type LegacyContainer = z.infer<typeof LegacyContainer>;

/** The operator's override of the importer's derived map of legacy event connections to the new core's source and account
 * (`--connections <file>`, optional). Names only, no secret. */
/** What the host tells the importer about legacy's apps, names only (the importer's `AppHost`, passed in AIDENHQ_LEGACY_APP_HOST). */
export const AppHostFacts = z.object({
  secrets: z.array(z.string()),
  volumes: z.array(z.object({ app: z.string(), name: z.string(), kind: z.enum(["volume", "dir"]), target: z.string().nullable() })),
});
export type AppHostFacts = z.infer<typeof AppHostFacts>;
/** What the host tells the importer about legacy's vault for the dry run's connections plan: its file paths (names only) and the address each
 * OAuth token file was signed in at (a public URL, never a token). Passed in AIDENHQ_LEGACY_CONNECTIONS. */
export const ConnectionHostFacts = z.object({ files: z.array(z.string()), endpoints: z.record(z.string(), z.string()) });
export type ConnectionHostFacts = z.infer<typeof ConnectionHostFacts>;
// A module folder's name and an agent key (the manifest's own name form: no slash, no dot): the updater builds host paths from them.
const MODULE_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const AGENT_KEY = MODULE_NAME;
export const Connections = z.record(z.string().min(1), z.strictObject({ source: z.string().min(1), account: z.string().min(1) }));
export type Connections = z.infer<typeof Connections>;

export const CutoverState = z.object({
  phase: CutoverPhase,
  legacyRoot: z.string(),
  owner: z.string().nullable(),
  connections: Connections.default({}),
  to: CoreManifest,
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** When this attempt started: alert ids carry it, so a retry after a rollback is told again. */
  attempt: z.string(),
  /** Legacy's local modules (recorded at `precopied`): the instance commit they are pinned at (null: the checkout is not under
   * git), whether this attempt made it (only then is it pushed at `good`), each module's agents and apps, and the ones left off
   * (by the port, then by the final import), which are archived at `good`. */
  local: z
    .object({
      sha: z.string().nullable(),
      made: z.boolean(),
      modules: z.array(z.object({ module: z.string().regex(MODULE_NAME), agents: z.array(z.string().regex(AGENT_KEY)), apps: z.array(z.string()), line: z.string() })),
      left: z.array(z.string()),
    })
    .nullable()
    .default(null),
  /** What legacy ran at `checked`; a rollback restores exactly this set. */
  legacy: z.object({ units: z.array(LegacyUnit), containers: z.array(LegacyContainer) }).nullable(),
  /** Legacy jobs still running when the drain's bound passed: killed once the legacy kernel is stopped, imported as interrupted. */
  interrupted: z.array(z.string()),
  /** The attempt that laid out the new core on this host (also written into that core's vault as `cutover_layout`): only a
   * core carrying this id is ever discarded. Carried from attempt to attempt. */
  coreLeft: z.string().nullable(),
  /** `good` and `rolled_back` are steps of their own: settled once they ran to the end. */
  settled: z.boolean(),
  /** The phase whose failure settled or started the rollback. */
  last: Before.nullable(),
  why: z.string().nullable(),
  at: z.string(),
});
export type CutoverState = z.infer<typeof CutoverState>;

// ---- the legacy host's units

/** Every legacy unit the cutover stops at `ingress_stopped`, disables at reopen and deletes at `good`. `@` matches a template's instances. */
export const LEGACY_UNITS: readonly string[] = [
  "aidenhq-kernel.service",
  "aidenhq-computers.service",
  // The canary's browser network: the launcher makes one internal network per app_page_canary run (core/launcher/appnet.ts).
  "aidenhq-canary-net.service",
  "aidenhq-apps-tools-net.service",
  "aidenhq-ci-net.service",
  // Folded into the updater (phase 6's computer-net.sh runs at every `serve` start): the legacy unit goes.
  "aidenhq-computer-net.service",
  "aidenhq-apply-recover.service",
  // Legacy apps-mcp's Docker socket proxy: the new core reaches Docker its own way.
  "aidenhq-docker-proxy.service",
  "aidenhq-docker-proxy.socket",
  "aidenhq-backup.service",
  "aidenhq-backup.timer",
  "aidenhq-host-metrics.service",
  "aidenhq-host-metrics.timer",
  "aidenhq-security-sbom.service",
  "aidenhq-security-sbom.timer",
  "prune-docker.service",
  "prune-docker.timer",
  "aidenhq-host-setup.path",
  "aidenhq-host-setup.service",
  // The public firewall's rerender when legacy's module door file changes: that file is legacy's, and deleting it with the old checkout
  // would render the table again without the ports the updater lets through. The boot unit stays (KEPT_UNITS).
  "aidenhq-public-fw.path",
  "aidenhq-public-fw-reload.service",
  "aidenhq-transcripts.path",
  "aidenhq-transcripts.service",
  "aidenhq-ci-runner@.service",
  "aidenhq-thp.service",
  // The legacy installer's own user units (aidenhq-distro install.sh `disk_guard`, on every install it made): its disk guard
  // (the updater's reclaim replaces it) and, on installs from before the lean core, the run-history prune, the runner and the
  // gateway, whose unit files an update never removed.
  "aidenhq-disk-guard.service",
  "aidenhq-disk-guard.timer",
  "prune-runs.service",
  "prune-runs.timer",
  "aidenhq-runner.service",
  "aidenhq-gateway.service",
];

/**
 * Units the cutover never touches: the vault and the updater (kept by phase 7); the public firewall, which filters every host
 * port at boot and in which the updater opens the ports the core publishes (exposure.ts `syncFirewall`); the host's kernel updates, which no part of the new core replaces; and the
 * distro's graduation VM (`/usr/local/bin/aidenhq-graduation`, a release-testing host's own unit, not part of the legacy
 * install).
 */
export const KEPT_UNITS: readonly string[] = [
  // Legacy's vault stays mounted (Docker requires it until reopen) and the new core's has its own name.
  "aidenhq-vault.service",
  "aidenhq-core-vault.service",
  "aidenhq-updater.service",
  "aidenhq-public-fw.service",
  // ops/vm/kernel-updates.sh, installed by ops/vm/setup.sh: a migrated host keeps taking kernel packages from the distro's
  // -updates pocket and pruning the superseded ones.
  "aidenhq-kernel-updates.service",
  "aidenhq-kernel-updates.timer",
  "aidenhq-graduation-vm.service",
  // The bridge release's root trigger (ops/units/aidenhq-cutover.*): it runs this verb, so the verb never stops it; the trigger
  // removes itself once the cutover is good.
  "aidenhq-cutover.path",
  "aidenhq-cutover.service",
];

/** The table's name for a found unit: a template's instance (`aidenhq-ci-runner@3.service`) is its template. */
const template = (name: string) => name.replace(/@[^.]+\./, "@.");

/** Retired: the cutover stops, disables and deletes it. */
export const isLegacyUnit = (name: string): boolean => LEGACY_UNITS.includes(template(name));

/** What legacy's instance says about its runners: whether its ci module is on, the fleet org and the other orgs' runner group. */
export type CiFacts = { enabled: boolean; fleetOrg: string | null; group: string };
export const RUNNER_UNIT = /^aidenhq-ci-runner@(.+)\.service$/;
