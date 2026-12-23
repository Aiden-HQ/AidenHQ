// The cutover's pure decisions (plan p8 Task 9 and "Cutover state machine"): the state file's shape, the step reducer, resume,
// the legacy unit table and the `checked` rules. The shell (cutover.ts) records the state, calls the hosts and feeds results back.
import { z } from "zod";
import { reserveBytes } from "../kinds/index.ts";
import { CoreManifest } from "./decide.ts";

// Before the commit point: a failure rolls legacy back. From `reopening` on: only forward.
const Before = z.enum(["checked", "installed", "precopied", "frozen", "imported", "ingress_stopped", "verified"]);
type Before = z.infer<typeof Before>;
export const CutoverPhase = z.enum([...Before.options, "reopening", "good", "rolled_back", "failed", "failed_forward", "failed_hard"]);
export type CutoverPhase = z.infer<typeof CutoverPhase>;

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
/** `aidenhq import --apps`: each legacy app's line, and the one volume the verb copies into the app's new one. */
export const AppsPlanOut = z.object({ apps: z.array(z.object({ app: z.string(), line: z.string(), copy: z.object({ name: z.string(), kind: z.enum(["volume", "dir"]) }).loose().nullable() }).loose()) });
export type AppsPlanOut = z.infer<typeof AppsPlanOut>;
/** `import --archive`'s answer (the kernel's `ArchiveOut`): each item kept, by its path under the archive folder. */
export const ArchiveOut = z.object({ archived: z.array(z.object({ path: z.string(), from: z.string(), size: z.number(), module: z.string().nullable(), tables: z.array(z.string()).optional() }).loose()) });
export type ArchiveOut = z.infer<typeof ArchiveOut>;
export const APP_HOST_ENV = "AIDENHQ_LEGACY_APP_HOST";
/** What the cutover verb itself could not copy, for the tail to list (`[{ ref, why }]`). */
export const LEFT_ENV = "AIDENHQ_MOVE_LEFT";

/** What the host tells the importer about legacy's vault for the dry run's connections plan: its file paths (names only) and the address each
 * OAuth token file was signed in at (a public URL, never a token). Passed in AIDENHQ_LEGACY_CONNECTIONS. */
export const ConnectionHostFacts = z.object({ files: z.array(z.string()), endpoints: z.record(z.string(), z.string()) });
export type ConnectionHostFacts = z.infer<typeof ConnectionHostFacts>;
export const CONNECTION_HOST_ENV = "AIDENHQ_LEGACY_CONNECTIONS";
/** `aidenhq import --connections-plan`: each connection legacy had a sign-in, key or address for, with the line saying how it carries (or why not). */
export const ConnectionsPlanOut = z.object({ connections: z.array(z.object({ connection: z.string(), carried: z.boolean(), line: z.string() })) });
export type ConnectionsPlanOut = z.infer<typeof ConnectionsPlanOut>;

// A module folder's name and an agent key (the manifest's own name form: no slash, no dot): the updater builds host paths from them.
const MODULE_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const AGENT_KEY = MODULE_NAME;
/** What the final import stage answered (`aidenhq import --stage final`): its report's listed items, the local modules it left off among them. */
export const StageOut = z.object({ report: z.object({ listed: z.array(z.object({ kind: z.string(), ref: z.string() }).loose()) }).loose() }).loose();
/** `aidenhq import --local-modules`: each local module of legacy's instance checkout, whether it ports clean, and its line. */
export const LocalPortOut = z.object({
  modules: z.array(z.object({ module: z.string().regex(MODULE_NAME), state: z.enum(["ported", "kept", "needs_agent"]), written: z.boolean(), apps: z.array(z.string()), agents: z.array(z.string().regex(AGENT_KEY)), line: z.string() }).loose()),
});
export type LocalPortOut = z.infer<typeof LocalPortOut>;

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

export type CutoverResult =
  | { ok: true; legacy?: CutoverState["legacy"]; interrupted?: string[]; local?: CutoverState["local"] }
  /** `marked`: a failed `installed` step had already written this attempt's mark on the core it laid out. */
  | { ok: false; why: string; marked?: boolean };

const FORWARD: Record<Before | "reopening", CutoverPhase> = {
  checked: "installed",
  installed: "precopied",
  precopied: "frozen",
  frozen: "imported",
  imported: "ingress_stopped",
  ingress_stopped: "verified",
  verified: "reopening",
  reopening: "good",
};

const isBefore = (p: CutoverPhase): p is Before => Before.safeParse(p).success;

/** Nothing is left to run for this state. */
export const cutoverSettled = (s: CutoverState): boolean =>
  s.phase === "failed" || s.phase === "failed_forward" || s.phase === "failed_hard" || ((s.phase === "good" || s.phase === "rolled_back") && s.settled);

/** The state after the current phase's step returned `r`. */
export function cutoverStep(s: CutoverState, r: CutoverResult): CutoverState {
  if (cutoverSettled(s)) return s;
  const why = (r: { why: string }) => (s.why ? `${s.why}; then ${s.phase} failed: ${r.why}` : `${s.phase}: ${r.why}`);
  // A finish that did not complete stays unsettled: the next run repeats it.
  if (s.phase === "good") return r.ok ? { ...s, settled: true } : s;
  if (s.phase === "rolled_back") return r.ok ? { ...s, settled: true } : { ...s, phase: "failed_hard", why: why(r) };
  if (s.phase === "reopening") return r.ok ? { ...s, phase: "good", settled: false } : { ...s, phase: "failed_forward", why: why(r) };
  if (!isBefore(s.phase)) return s;
  if (!r.ok) {
    // `checked` changed nothing but the apply lock, which dies with this process.
    if (s.phase === "checked") return { ...s, phase: "failed", why: why(r), last: "checked" };
    return { ...s, phase: "rolled_back", settled: false, why: why(r), last: s.phase, coreLeft: s.phase === "installed" && r.marked ? s.attempt : s.coreLeft };
  }
  // Once `installed` has laid the core out and marked it, it is this attempt's.
  const coreLeft = s.phase === "installed" ? s.attempt : s.coreLeft;
  return { ...s, phase: FORWARD[s.phase], coreLeft, ...(r.legacy ? { legacy: r.legacy } : {}), ...(r.interrupted ? { interrupted: r.interrupted } : {}), ...(r.local ? { local: r.local } : {}) };
}

export type Resume = { run: CutoverState } | { done: CutoverState } | { refused: string };

/**
 * What a restart (a reboot, a kill, the owner running the verb again) does with a recorded state. Before the commit point it
 * continues, re-entering at the phase that set up the host state a reboot undoes (enabled legacy units and containers with a
 * restart policy come back), or rolls back on `--rollback`. From `reopening` on it only recovers forward.
 */
export function cutoverResume(s: CutoverState, o: { rollback: boolean }): Resume {
  const back = (): Resume => ({ run: { ...s, phase: "rolled_back", settled: false, why: s.why ?? "the owner asked for a rollback", last: s.last ?? (isBefore(s.phase) ? s.phase : null) } });
  switch (s.phase) {
    case "reopening":
    case "good":
    case "failed_forward":
      if (o.rollback) return { refused: "the new core has reopened: legacy is never restarted after the commit point, fixes go forward" };
      if (s.phase === "good" && s.settled) return { done: s };
      // Every reopening step is idempotent and a crash may have stopped between any two: all of them run again. Running the verb
      // again after a failed reopen is the owner's forward retry, once the cause is fixed.
      return { run: s.phase === "failed_forward" ? { ...s, phase: "reopening" } : s };
    case "rolled_back":
      return s.settled && !o.rollback ? { done: s } : { run: { ...s, settled: false } };
    case "failed_hard":
      // The rollback itself failed: `--rollback` runs every rollback step again (each is idempotent).
      return o.rollback ? { run: { ...s, phase: "rolled_back", settled: false } } : { done: s };
    // `checked` changed nothing: there is nothing to roll back, and a crash in it simply stops.
    case "failed":
      return { done: s };
    case "checked":
      return o.rollback ? { run: { ...s, phase: "failed", why: "stopped before anything changed", last: "checked" } } : { run: s };
    case "imported":
      return o.rollback ? back() : { run: { ...s, phase: "frozen" } };
    case "verified":
      return o.rollback ? back() : { run: { ...s, phase: "ingress_stopped" } };
    default:
      return o.rollback ? back() : { run: s };
  }
}

// ---- the legacy host's units (phase 7 "Host units: keep or retire")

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

/** Found units the tables do not name: each stops `checked`, by name. Transient apply units (`aidenhq-apply-<id>`) are runs, not units. */
export function unknownUnits(found: readonly string[]): string[] {
  return found.filter((n) => !isLegacyUnit(n) && !KEPT_UNITS.includes(n) && !/^aidenhq-apply-(?!recover\.)/.test(n)).sort();
}

// ---- `checked`

type CheckedFacts = {
  /** Unit names found on the host in either scope (unit files and loaded instances). */
  units: string[];
  disk: { free: number; total: number; dev: number };
  /** Docker's data root, where the apps' volumes are copied to (`dev` tells whether it is the same filesystem as `disk`). */
  dockerDisk: { free: number; total: number; dev: number };
  /** Bytes the import copies: the warehouse, Paperclip's database, legacy `data/` and the runner logs. */
  sizes: { warehouse: number; paperclip: number; data: number; logs: number; volumes: number };
  /** New-core data on this host that no attempt of this cutover made. */
  coreInstalled: boolean;
  /** Legacy keeps its data outside the checkout (`AIDENHQ_DATA_DIR`): the importer reads `<checkout>/data`. */
  dataElsewhere: string | null;
  /** Legacy is already frozen, or its warehouse already read-only: a rollback would undo what someone else set. */
  frozen: boolean;
  warehouseReadOnly: boolean;
  /** Volumes of legacy's warehouse project while no warehouse container exists: a warehouse taken down, its data kept (never "none"). */
  warehouseOrphans?: string[];
  /** Legacy compose services in the new core's project that hold a name the held core starts before reopen. */
  clashes: string[];
  /** The CI runners legacy keeps enabled while its ci module is on, and whether the target release ships their image. */
  ciRunners?: number;
  runnerImage?: boolean;
};

/** Whether a legacy install may cut over to `release`. A release that names the legacy product its importer reads (`legacy`)
 * carries the cutover for that product: the importer checks the host runs exactly it. One with neither `legacy` nor a checkpoint
 * (`min_from`) predates the field and is left to the importer too. Any other release is out of a legacy install's reach. */
export function checkpointRefusal(release: CoreManifest): string | null {
  if (release.legacy !== undefined || release.min_from === null) return null;
  return `${release.release} needs ${release.min_from} installed first and carries no cutover: a legacy install moves onto the new core only through a release that names its legacy product (the manifest's legacy field, which must be the sha in <legacy root>/data/applied-product), or through ${release.min_from} when that checkpoint imports it. Run the same cutover command (same options, a dry run stays a dry run) with that release`;
}

/** The host-side reasons `checked` stops (the release and owner verdict comes from the importer). Empty: go on. */
export function checkedProblems(f: CheckedFacts): string[] {
  const out: string[] = [];
  const unknown = unknownUnits(f.units);
  if (unknown.length) out.push(`legacy units this cutover does not know: ${unknown.join(", ")}`);
  // `data/` twice: imported into the new database, and staged as the copy the held kernel reads (its stores and files, at most
  // `data/` itself); the runner logs are staged once.
  // The apps' volumes are copied onto Docker's filesystem: counted with the rest only when that is the same one.
  const together = f.dockerDisk.dev === f.disk.dev;
  const copy = f.sizes.warehouse + f.sizes.paperclip + 2 * f.sizes.data + f.sizes.logs + (together ? f.sizes.volumes : 0);
  const need = Math.ceil((copy * 13) / 10) + reserveBytes(f.disk.total);
  if (f.disk.free < need) out.push(`not enough disk: ${f.disk.free} bytes free, ${need} needed (1.3 x ${copy} copied + reserve ${reserveBytes(f.disk.total)})`);
  const volumesNeed = Math.ceil((f.sizes.volumes * 13) / 10) + reserveBytes(f.dockerDisk.total);
  if (!together && f.sizes.volumes > 0 && f.dockerDisk.free < volumesNeed) out.push(`not enough disk for the apps' volumes on Docker's filesystem: ${f.dockerDisk.free} bytes free, ${volumesNeed} needed`);
  if (f.coreInstalled) out.push("a new-core install already runs on this host");
  if (f.dataElsewhere) out.push(`legacy keeps its data at ${f.dataElsewhere}, outside the checkout: the importer reads <checkout>/data`);
  if (f.frozen) out.push("legacy is already frozen: run aidenhq-freeze off first");
  if (f.warehouseReadOnly) out.push("the legacy warehouse is already read-only: reset its default_transaction_read_only first");
  if (f.warehouseOrphans?.length) out.push(`legacy's warehouse has no container but its data is kept (${f.warehouseOrphans.join(", ")}): start the warehouse again, then run the cutover again`);
  if (f.clashes.length) out.push(`legacy compose services clash with the new core's: ${f.clashes.join(", ")}`);
  if ((f.ciRunners ?? 0) > 0 && f.runnerImage === false) out.push(`legacy runs ${f.ciRunners} CI runners, but the target release ships no ci-runner image: private repositories' CI would stop`);
  return out;
}

// ---- the CI runners (legacy `aidenhq-ci-runner@[<org>-]<n>` user units; the new core's `ci_runners` setting)

/** What legacy's instance says about its runners: whether its ci module is on, the fleet org and the other orgs' runner group. */
export type CiFacts = { enabled: boolean; fleetOrg: string | null; group: string };
type RunnerCount = { org: string; count: number };
export const RUNNER_UNIT = /^aidenhq-ci-runner@(.+)\.service$/;
// A GitHub organization or user name, as the setting stores it.
const ORG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/**
 * Each org's enabled runner units, exactly as legacy ran them: `@<n>` serves the fleet org, `@<org>-<n>` that org (an org name may
 * hold dashes: the number is after the last one). Enabled is what the owner declared, whether the unit runs, waits out a refused
 * token (activating) or failed. Fleet units without a fleet org, and ids that name no org, are `unnamed`: legacy could not run them.
 * The one conversion the dry run, `checked` and every import stage use.
 */
export function ciRunnerCounts(units: readonly LegacyUnit[], fleetOrg: string | null): { counts: RunnerCount[]; unnamed: number } {
  const by = new Map<string, RunnerCount>();
  let unnamed = 0;
  for (const u of units) {
    const id = u.scope === "user" && u.enabled ? RUNNER_UNIT.exec(u.name)?.[1] : undefined;
    if (id === undefined) continue;
    const org = /^\d+$/.test(id) ? fleetOrg : (/^(.+)-\d+$/.exec(id)?.[1] ?? null);
    if (!org || !ORG.test(org)) {
      unnamed++;
      continue;
    }
    const k = org.toLowerCase();
    const c = by.get(k) ?? { org, count: 0 };
    c.count++;
    by.set(k, c);
  }
  const fleet = fleetOrg?.toLowerCase();
  const counts = [...by.values()].sort((a, b) => (a.org.toLowerCase() === fleet ? -1 : b.org.toLowerCase() === fleet ? 1 : a.org.localeCompare(b.org)));
  return { counts, unnamed };
}

/** The `ci_runners` value for these counts ("" for none). */
export const ciRunnersValue = (counts: readonly RunnerCount[]): string => counts.map((c) => `${c.org}:${c.count}`).join(" ");

/** The dry run's lines for the runners: each org with its count and the runner group it registers in. */
export function ciRunnerLines(units: readonly LegacyUnit[], ci: CiFacts): string[] {
  const { counts, unnamed } = ciRunnerCounts(units, ci.fleetOrg);
  const total = counts.reduce((n, c) => n + c.count, 0) + unnamed;
  if (!ci.enabled) return total ? [`ci runners: legacy's ci module is off, so its ${total} enabled runner units are not carried`] : [];
  if (!total) return ["ci runners: legacy has none enabled"];
  const fleet = ci.fleetOrg?.toLowerCase();
  const group = (org: string) => (org.toLowerCase() === fleet ? "Default group" : ci.group ? `group ${ci.group}` : "no runner group set: they wait for ci_org_runner_group");
  const out = counts.map((c) => `ci runners: ${c.org} x${c.count} (${group(c.org)})`);
  if (unnamed) out.push(`ci runners: ${unnamed} runner units name no org legacy could serve (no github_fleet_org for @<n>): not carried`);
  return out;
}
