// A patch inside its record (spec §6, §11): revalidate into an exact `name=version` list, prove it with a simulation, then install it non-interactively with services and boot ID read around it.
// Every §11 rule is here in order; every argument list is a constant of this module (apt.ts), so nothing a request wrote reaches a host. The rules are pure functions (fixture-tested); `runPatch` opens the connection.
import {
  classify, detect, parseAptConfig, parseHolds, parseOsRelease, parsePolicy, parseSecurityStatus, parseSimulatedUpgrade, parseUnits, unattendedUpgrades,
  type Family, type Readout,
} from "./apt.ts";
import {
  downloadEstimate, exactList, diskVerdict, estimateCommand, installCommand, listHash, parseSimulation, releaseJumps, SIMULATE_UPGRADE,
  simulationProblems, UPDATE_ARGV, word, type Planned,
} from "./apt.ts";
import { parseDf, READ, stateOfError } from "./status.ts";
import { TIMEOUTS, type Connection } from "./ssh.ts";
import type { Machine } from "./config.ts";

export interface PatchArgs {
  machine: string;
  mode: "security" | "full";
  reboot_policy: "auto" | "ask";
  fingerprint: string;
  packages: string[];
  hash: string;
}

/** When the host no longer matches the record, its hash is compared with the host's now and a mismatch never runs the old list (§11.1); the kernel re-files a new record from the fresh list. */
export class StalePatch extends Error {
  readonly code = "stale_patch";
  readonly machine: string;
  readonly expected: string;
  readonly actual: string;
  readonly packages: string[];
  constructor(machine: string, expected: string, actual: string, packages: string[]) {
    super(`${machine}: the package set changed since the record was filed (filed ${expected.slice(0, 12)}…, now ${actual.slice(0, 12)}…): nothing was installed`);
    this.name = "StalePatch";
    this.machine = machine;
    this.expected = expected;
    this.actual = actual;
    this.packages = packages;
  }
}

export class PatchRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PatchRefused";
    this.code = code;
  }
}

export interface ServiceChange {
  stopped: string[];
  restarted: string[];
}

export const START_TIME = (unit: string) => ["systemctl", "show", "-p", "ActiveEnterTimestamp", "--value", unit];

export function startSeconds(text: string): number | null {
  const t = Date.parse(text.trim());
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** §11.7-8: a unit that ran and does not now is `stopped` (flagged, never restarted); one still running whose start moved was restarted by a maintainer script, and is named. */
export function serviceChange(before: { units: string[]; starts: Map<string, number | null> }, after: { units: string[]; starts: Map<string, number | null> }): ServiceChange {
  const now = new Set(after.units);
  const stopped = before.units.filter((u) => !now.has(u)).sort();
  const restarted = before.units
    .filter((u) => now.has(u))
    .filter((u) => { const a = before.starts.get(u) ?? null, b = after.starts.get(u) ?? null; return a != null && b != null && b > a; })
    .sort();
  return { stopped, restarted };
}

export interface PatchOutcome {
  ok: boolean;
  machine: string;
  mode: "security" | "full";
  fingerprint: string;
  hash: string;
  installed: Planned[];
  held: string[];
  before: string[];
  after: string[];
  stopped: string[];
  restarted: string[];
  boot_id_before: string;
  boot_id_after: string;
  reboot_needed: boolean;
  unattended_upgrades: boolean;
  disk: { root_free_gb: number | null; boot_free_gb: number | null };
  needed_gb: number;
  detail?: string;
  refused?: string;
}

export function planFrom(readout: Readout, mode: "security" | "full"): Planned[] {
  return exactList(readout.upgradable, readout.security, mode);
}

export const hashOf = (list: Planned[]) => listHash(list.map(word));

/** §11.4: a broken dpkg state is not patched over. `dpkg --audit` names half-configured packages; non-empty stops the run for the owner to decide (this run never repairs). It runs as the SSH user: a host whose sudo covers only APT is not refused for a privilege the audit never needed. */
export const DPKG_AUDIT = ["dpkg", "--audit"];

export function installedFrom(policy: Map<string, { installed?: string; candidate?: string; suites: string[] }>): Map<string, string | undefined> {
  return new Map([...policy].map(([name, p]) => [name, p.installed]));
}

/** The revalidation (§11.1) as one read: `apt-get update`, then the upgradable set again with versions and the security subset. Pure over its inputs so fixtures assert the list and its hash. */
export function revalidate(i: { os: string; policy: string; simulated: string; holds?: string; units?: string; bootId?: string; rebootRequired?: boolean; freeRootGb?: number | null; freeBootGb?: number | null; unattendedUpgrades?: boolean; securityStatus?: string }, mode: "security" | "full"): { family: Family } | { unsupported: string } | { readout: Readout; list: Planned[]; hash: string } {
  const d = detect(parseOsRelease(i.os));
  if ("unsupported" in d) return d;
  const holds = parseHolds(i.holds ?? "");
  const sim = i.simulated ?? "";
  // The set is what the simulation says apt would upgrade, read against the policy table for the candidate version. The space is a separate read: the simulation prints no `Need to get` line.
  const planned = new Map(parseSimulatedUpgrade(sim).map((p) => [p.name, p.version]));
  // `ubuntu-security-status` names ESM-apps packages not on a `-security` suite; the read path counts them, so revalidation must too or a security plan would omit a package the page showed (§5, §11.1).
  const esm = i.securityStatus ? (parseSecurityStatus(i.securityStatus)?.esm_apps ?? []) : [];
  const { upgradable, security } = classify(parsePolicy(i.policy), holds, esm, planned);
  const list = exactList(upgradable, security, mode);
  return {
    readout: { family: d.family, distro: "", upgradable, security, security_known: true, reboot_needed: !!i.rebootRequired, services: parseUnits(i.units ?? ""), holds, disk: { root_free_gb: i.freeRootGb ?? null, boot_free_gb: i.freeBootGb ?? null }, boot_id: i.bootId ?? "", unattended_upgrades: i.unattendedUpgrades ?? false, security_note: "" },
    list,
    hash: hashOf(list),
  };
}

/** Every §11 gate in order as one verdict (hash, simulated plan, release guard, disk, broken state); `list` is the recomputed set. */
export function verifyPatch(rec: PatchArgs, fresh: { list: Planned[]; hash: string; downloaded_bytes: number | null; disk: { root_free_gb: number | null; boot_free_gb: number | null }; simulation: string; installed: Map<string, string | undefined>; audit: { code: number; stdout: string; stderr?: string }; holds: string[]; unattended_upgrades: boolean | null; reboot_needed: boolean }): { ok: true } | { ok: false; code: string; reason: string } | { stale: true } {
  // §11.1: what gets installed is what this last read showed; a different set is not the approved one.
  if (fresh.hash !== rec.hash) return { stale: true };
  if (fresh.list.length !== rec.packages.length || fresh.list.some((p, i) => word(p) !== rec.packages[i])) return { stale: true };
  // §11.4: the audit must have completed before its silence means clean: a failed read exits non-zero with empty stdout, and reading that as clean would patch over an interrupted state.
  if (fresh.audit.code !== 0) return { ok: false, code: "dpkg_audit_failed", reason: `dpkg --audit did not complete (exit ${fresh.audit.code}${fresh.audit.stderr?.trim() ? `: ${fresh.audit.stderr.trim().split("\n").slice(0, 3).join("; ")}` : ""}), so the package database's state is unknown: nothing was installed. Fix the host's dpkg state, then run again.` };
  const outside = simulationProblems(parseSimulation(fresh.simulation), rec.packages);
  if (outside.length) return { ok: false, code: "plan_mismatch", reason: `the plan is not what the record said: ${outside.slice(0, 5).join("; ")}${outside.length > 5 ? ` (and ${outside.length - 5} more)` : ""}. Nothing was installed.` };
  // §11.3: disk first, both places, on the estimate for *this exact list*. A host whose simulation printed no estimate is refused rather than judged against the 1 GB floor: guessing low is how a full `/boot` becomes a machine that does not come back.
  if (fresh.downloaded_bytes == null) return { ok: false, code: "disk_unknown", reason: "apt printed no download estimate for this exact list, so the space the run needs is unknown: nothing was installed rather than guess it" };
  const disk = diskVerdict(fresh.disk, fresh.downloaded_bytes);
  if (!disk.ok) return { ok: false, code: "low_disk", reason: disk.reason };
  if (fresh.audit.stdout.trim()) return { ok: false, code: "dpkg_broken", reason: `dpkg reports an interrupted run (${fresh.audit.stdout.trim().split("\n").slice(0, 8).join("; ")}), which this run would patch over. Nothing was installed, and the run does not repair it: finish or roll back that state on the host, then run again.` };
  const jump = releaseJumps(fresh.list, fresh.installed);
  if (jump.length) return { ok: false, code: "release_jump", reason: `this would move the release, not patch it: ${jump.join(", ")}. Nothing was installed; a release upgrade is not this module's to do.` };
  return { ok: true };
}

export function describe(o: { installed: Planned[]; held: string[]; stopped: string[]; restarted: string[]; unattended_upgrades: boolean | null; disk: { root_free_gb: number | null; boot_free_gb: number | null } }): string {
  const parts = [`${o.installed.length} package${o.installed.length === 1 ? "" : "s"} installed`];
  if (o.stopped.length) parts.push(`STOPPED and not restarted: ${o.stopped.join(", ")}`);
  if (o.restarted.length) parts.push(`restarted by its maintainer script: ${o.restarted.join(", ")}`);
  if (o.held.length) parts.push(`held, not upgraded: ${o.held.join(", ")}`);
  if (o.unattended_upgrades) parts.push("unattended-upgrades is on, and was left to do its own work");
  return parts.join("; ");
}

export async function runPatch(c: Connection, machine: Machine, rec: PatchArgs): Promise<PatchOutcome> {
  const base: PatchOutcome = {
    ok: false, machine: machine.name, mode: rec.mode, fingerprint: rec.fingerprint, hash: rec.hash, installed: [], held: [], before: [], after: [], stopped: [], restarted: [],
    boot_id_before: "", boot_id_after: "", reboot_needed: false, unattended_upgrades: false, disk: { root_free_gb: null, boot_free_gb: null }, needed_gb: 1,
  };
  try {
    // §11.9: the lock's own wait (600 s), then the refresh — the SSH deadline outlasts both.
    await c.exec([...UPDATE_ARGV], TIMEOUTS.lock);
    const os = await c.exec([...READ.osRelease]);
    const simulated = await c.exec([...SIMULATE_UPGRADE]);
    const names = [...new Set(parseSimulatedUpgrade(simulated.stdout).map((p) => p.name))].sort();
    const policy = names.length ? await c.exec(["apt-cache", "policy", ...names]) : { code: 0, stdout: "", stderr: "" };
    const holds = await c.probe([...READ.holds]);
    const unitsBefore = await c.exec([...READ.units]);
    const dfRoot = await c.probe([...READ.diskRoot]);
    const dfBoot = await c.probe([...READ.diskBoot]);
    const bootBefore = (await c.exec([...READ.bootId])).stdout.trim();
    const aptConfig = await c.exec([...READ.aptConfig]);
    const ua = await c.probe(["systemctl", "is-enabled", "unattended-upgrades"]);
    // The probe's exit status and words together decide; an unexpected failure is a refusal, never an "on" skip.
    const uaState = unattendedUpgrades(parseAptConfig(aptConfig.stdout), ua);
    if (uaState === "unknown") return { ...base, detail: `systemctl could not say whether unattended-upgrades is on (exit ${ua.code}${ua.stderr.trim() ? `: ${ua.stderr.trim().split("\n")[0]}` : ""}), so this run did not patch and did not skip: fix the host's systemd state, then run again.`, refused: "unattended_upgrades_unknown" };
    const rebootBefore = await c.probe(["test", "-f", "/var/run/reboot-required"]);
    // Read-only, and readable by the SSH user on a normal apt host: no sudo requirement for a check that changes nothing.
    const audit = await c.probe([...DPKG_AUDIT]);
    const secStatus = await c.probe([...READ.securityStatus]);
    const fresh = revalidate({
      os: os.stdout, policy: policy.stdout, simulated: simulated.stdout, holds: holds.code === 0 ? holds.stdout : "",
      units: unitsBefore.stdout, bootId: bootBefore, rebootRequired: rebootBefore.code === 0,
      freeRootGb: parseDf(dfRoot.stdout).root_free_gb, freeBootGb: parseDf(dfBoot.stdout).boot_free_gb,
      unattendedUpgrades: uaState === "on",
      securityStatus: secStatus.code === 0 ? secStatus.stdout : undefined,
    }, rec.mode);
    if ("unsupported" in fresh) return { ...base, detail: fresh.unsupported, refused: "unsupported" };
    // §11.1: the hash is compared before anything runs; a set that moved since filing stops here and a new record is filed for what this read showed, never the approved one.
    if (fresh.hash !== rec.hash || fresh.list.length !== rec.packages.length || fresh.list.some((p, i) => word(p) !== rec.packages[i])) {
      throw new StalePatch(machine.name, rec.hash, fresh.hash, fresh.list.map(word));
    }
    if (!fresh.list.length) return { ...base, ok: true, detail: "nothing to install: the last read found no upgrade left for this mode", held: fresh.readout.holds };
    // The simulation runs the record's exact list (§11.1): its own summary proves the plan is exactly the change. The inventory simulation covers every upgradable package, a wider set than a security-only record, and would refuse every security patch.
    const exact = await c.exec(installCommand(rec.packages, true), TIMEOUTS.lock);
    // The space comes from the same words with `--print-uris` (§11.3): a simulation prints no `Need to get` line (reading it refused every patch as `disk_unknown`). It takes no lock and isn't waited out (plain 120 s read bound), so it never queues behind the install it is proving.
    const estimate = await c.exec(estimateCommand(rec.packages));
    const downloaded = downloadEstimate(estimate.stdout);
    const verdict = verifyPatch(rec, {
      list: fresh.list, hash: fresh.hash, downloaded_bytes: downloaded, disk: fresh.readout.disk, simulation: exact.stdout,
      installed: installedFrom(parsePolicy(policy.stdout)), audit, holds: fresh.readout.holds,
      unattended_upgrades: fresh.readout.unattended_upgrades, reboot_needed: fresh.readout.reboot_needed,
    });
    Object.assign(base, { held: fresh.readout.holds, before: fresh.readout.services, boot_id_before: bootBefore, unattended_upgrades: fresh.readout.unattended_upgrades, disk: fresh.readout.disk, needed_gb: diskNeeded(downloaded ?? 0) });
    if ("stale" in verdict) throw new StalePatch(machine.name, rec.hash, fresh.hash, fresh.list.map(word));
    if (!verdict.ok) return { ...base, detail: verdict.reason, refused: verdict.code };
    // §11.10: when unattended-upgrades patches this host, the module stays out of its way: refreshing and reading is harmless but installing would race it. A clean outcome, not a failure: waking the agent hourly to say the host looks after itself would be noise.
    if (fresh.readout.unattended_upgrades) return { ...base, ok: true, unattended_upgrades: true, held: fresh.readout.holds, detail: `unattended-upgrades is on for this host, and it was left to do the work: this run installed nothing, so the two never race. Turn it off on the host if this module should patch it instead.` };
    // §11.7-8: units are read with start times *before* the install, so a maintainer script's restart shows as a moved start; reading both sides afterwards would report no change.
    const beforeUnits = fresh.readout.services;
    const beforeStarts = await startTimes(c, beforeUnits);
    await c.exec(installCommand(rec.packages), TIMEOUTS.install);
    const unitsAfter = await c.exec([...READ.units]);
    const bootAfter = (await c.exec([...READ.bootId])).stdout.trim();
    const rebootAfter = await c.probe(["test", "-f", "/var/run/reboot-required"]);
    const before = serviceChange({ units: beforeUnits, starts: beforeStarts }, { units: parseUnits(unitsAfter.stdout), starts: await startTimes(c, parseUnits(unitsAfter.stdout)) });
    const installed = fresh.list.filter((p) => p.name);
    return {
      ...base, ok: true, installed, held: fresh.readout.holds, after: parseUnits(unitsAfter.stdout),
      stopped: before.stopped, restarted: before.restarted, boot_id_after: bootAfter, reboot_needed: rebootAfter.code === 0,
      detail: describe({ installed, held: fresh.readout.holds, stopped: before.stopped, restarted: before.restarted, unattended_upgrades: fresh.readout.unattended_upgrades, disk: fresh.readout.disk }),
    };
  } catch (e) {
    // §11.1: a set that moved is not a failed patch — the caller files a replacement record for what this last read showed, and only
    // it can (the kernel's re-plan ran before this run's refresh). It is rethrown as itself, never flattened into a refusal.
    if (e instanceof StalePatch) throw e;
    const { state, detail } = stateOfError(e);
    return { ...base, detail: (e as Error).message ? String((e as Error).message).slice(0, 500) : detail, refused: (e as { code?: string }).code ?? state };
  }
}

/** Each unit's start time, read one at a time (a unit that vanished answers nothing, and is not a failure). */
async function startTimes(c: Connection, units: string[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  for (const u of units) {
    const r = await c.probe(START_TIME(u)).catch(() => undefined);
    out.set(u, r ? startSeconds(r.stdout) : null);
  }
  return out;
}

const diskNeeded = (bytes: number) => Math.max(1, (bytes / 1024 ** 3) * 2);

