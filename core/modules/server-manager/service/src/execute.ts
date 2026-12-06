// A patch run: derive the exact `name=version` list, prove it with a simulation, then install it non-interactively with services and boot ID read around it.
// Every safety rule is here in order; every argument list is a constant of this module (apt.ts), so nothing a request wrote reaches a host. The rules are pure functions (fixture-tested); `runPatch` opens the connection.
import {
  downloadEstimate, exactList, diskVerdict, estimateCommand, installCommand, listHash, neededGb, parsePolicy, parseSimulation, parseUnits, releaseJumps,
  simulationProblems, UPDATE_ARGV, word, type Planned,
} from "./apt.ts";
import { READ, readFacts, readoutOf, stateOfError } from "./status.ts";
import { TIMEOUTS, type Connection } from "./ssh.ts";
import type { Machine } from "./config.ts";

/** What a patch run is asked for. `hash`, when given, is the package set the caller was shown: a host whose set moved since refuses. */
interface PatchRequest {
  mode: "security" | "full";
  fingerprint: string;
  hash?: string;
  /** Asked once more just before the install starts, after the refresh and any lock wait: false defers the run, so a window that closed meanwhile is never installed into. */
  windowOpen?: () => boolean;
}

/** The record one run is judged against: the set this run derived from the host, checked again by the simulation. */
export interface PatchArgs {
  machine: string;
  mode: "security" | "full";
  fingerprint: string;
  packages: string[];
  hash: string;
}

/** When the host's set no longer hashes to the one the caller named, nothing is installed: the caller reads the host again and asks for the new set. */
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

interface ServiceChange {
  stopped: string[];
  restarted: string[];
}

const START_TIME = (unit: string) => ["systemctl", "show", "--timestamp=utc", "-p", "ActiveEnterTimestamp", "--value", unit];

export function startSeconds(text: string): number | null {
  const t = Date.parse(text.trim());
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** A unit that ran and does not now is `stopped` (flagged, never restarted); one still running whose start moved was restarted by a maintainer script, and is named. */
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

export const hashOf = (list: Planned[]) => listHash(list.map(word));

/** A broken dpkg state is not patched over. `dpkg --audit` names half-configured packages; non-empty stops the run for the owner to decide (this run never repairs). It runs as the SSH user: a host whose sudo covers only APT is not refused for a privilege the audit never needed. */
export const DPKG_AUDIT = ["dpkg", "--audit"];

export function installedFrom(policy: Map<string, { installed?: string | undefined; candidate?: string | undefined; suites: string[] }>): Map<string, string | undefined> {
  return new Map([...policy].map(([name, p]) => [name, p.installed]));
}

/** Every safety gate after the hash check, as one verdict (dpkg state, simulated plan, disk, release guard); `list` is the recomputed set, already equal to the record's. */
export function verifyPatch(rec: PatchArgs, fresh: { list: Planned[]; downloaded_bytes: number | null; disk: { root_free_gb: number | null; boot_free_gb: number | null }; simulation: string; installed: Map<string, string | undefined>; audit: { code: number; stdout: string; stderr?: string } }): { ok: true } | { ok: false; code: string; reason: string } {
  // The audit must have completed before its silence means clean: a failed read exits non-zero with empty stdout, and reading that as clean would patch over an interrupted state.
  if (fresh.audit.code !== 0) return { ok: false, code: "dpkg_audit_failed", reason: `dpkg --audit did not complete (exit ${fresh.audit.code}${fresh.audit.stderr?.trim() ? `: ${fresh.audit.stderr.trim().split("\n").slice(0, 3).join("; ")}` : ""}), so the package database's state is unknown: nothing was installed. Fix the host's dpkg state, then run again.` };
  const outside = simulationProblems(parseSimulation(fresh.simulation), rec.packages);
  if (outside.length) return { ok: false, code: "plan_mismatch", reason: `the plan is not what the record said: ${outside.slice(0, 5).join("; ")}${outside.length > 5 ? ` (and ${outside.length - 5} more)` : ""}. Nothing was installed.` };
  // Disk first, both places, on the estimate for *this exact list*. A host whose simulation printed no estimate is refused rather than judged against the 1 GB floor: guessing low is how a full `/boot` becomes a machine that does not come back.
  if (fresh.downloaded_bytes == null) return { ok: false, code: "disk_unknown", reason: "apt printed no download estimate for this exact list, so the space the run needs is unknown: nothing was installed rather than guess it" };
  const disk = diskVerdict(fresh.disk, fresh.downloaded_bytes);
  if (!disk.ok) return { ok: false, code: "low_disk", reason: disk.reason };
  if (fresh.audit.stdout.trim()) return { ok: false, code: "dpkg_broken", reason: `dpkg reports an interrupted run (${fresh.audit.stdout.trim().split("\n").slice(0, 8).join("; ")}), which this run would patch over. Nothing was installed, and the run does not repair it: finish or roll back that state on the host, then run again.` };
  const jump = releaseJumps(fresh.list, fresh.installed);
  if (jump.length) return { ok: false, code: "release_jump", reason: `this would move the release, not patch it: ${jump.join(", ")}. Nothing was installed; a release upgrade is not this module's to do.` };
  return { ok: true };
}

export function describe(o: { installed: Planned[]; held: string[]; stopped: string[]; restarted: string[]; unattended_upgrades: boolean | null }): string {
  const parts = [`${o.installed.length} package${o.installed.length === 1 ? "" : "s"} installed`];
  if (o.stopped.length) parts.push(`STOPPED and not restarted: ${o.stopped.join(", ")}`);
  if (o.restarted.length) parts.push(`restarted by its maintainer script: ${o.restarted.join(", ")}`);
  if (o.held.length) parts.push(`held, not upgraded: ${o.held.join(", ")}`);
  if (o.unattended_upgrades) parts.push("unattended-upgrades is on, and was left to do its own work");
  return parts.join("; ");
}

export async function runPatch(c: Connection, machine: Machine, req: PatchRequest): Promise<PatchOutcome> {
  const base: PatchOutcome = {
    ok: false, machine: machine.name, mode: req.mode, fingerprint: req.fingerprint, hash: req.hash ?? "", installed: [], held: [], before: [], after: [], stopped: [], restarted: [],
    boot_id_before: "", boot_id_after: "", reboot_needed: false, unattended_upgrades: false, disk: { root_free_gb: null, boot_free_gb: null }, needed_gb: 1,
  };
  try {
    // The lock's own wait (600 s), then the refresh — the SSH deadline outlasts both.
    await c.exec([...UPDATE_ARGV], TIMEOUTS.lock);
    const facts = await readFacts(c, { state: true });
    if ("unsupported" in facts) return { ...base, detail: facts.unsupported, refused: "unsupported" };
    // The probe's exit status and words together decide; an unexpected failure is a refusal, never an "on" skip.
    const ua = facts.state!.unattendedProbe;
    if (facts.state!.unattended === "unknown") return { ...base, detail: `systemctl could not say whether unattended-upgrades is on (exit ${ua.code}${ua.stderr.trim() ? `: ${ua.stderr.trim().split("\n")[0]}` : ""}), so this run did not patch and did not skip: fix the host's systemd state, then run again.`, refused: "unattended_upgrades_unknown" };
    // Read-only, and readable by the SSH user on a normal apt host: no sudo requirement for a check that changes nothing.
    const audit = await c.probe([...DPKG_AUDIT]);
    const readout = readoutOf(facts);
    const list = exactList(readout.upgradable, readout.security, req.mode);
    const hash = hashOf(list);
    // The hash is compared before anything runs; a set that moved since the caller read it stops here, never installing a list nobody saw.
    if (req.hash !== undefined && req.hash !== hash) throw new StalePatch(machine.name, req.hash, hash, list.map(word));
    const rec: PatchArgs = { machine: machine.name, mode: req.mode, fingerprint: req.fingerprint, packages: list.map(word), hash };
    base.hash = hash;
    if (!list.length) return { ...base, ok: true, detail: "nothing to install: the last read found no upgrade left for this mode", held: readout.holds };
    // The simulation runs the record's exact list: its own summary proves the plan is exactly the change. The inventory simulation covers every upgradable package, a wider set than a security-only record, and would refuse every security patch.
    const exact = await c.exec(installCommand(rec.packages, true), TIMEOUTS.lock);
    // The space is its own `--print-uris` read: a simulation prints no `Need to get` line.
    const estimate = await c.exec(estimateCommand(rec.packages));
    const downloaded = downloadEstimate(estimate.stdout);
    const verdict = verifyPatch(rec, {
      list, downloaded_bytes: downloaded, disk: readout.disk, simulation: exact.stdout, installed: installedFrom(parsePolicy(facts.policy)), audit,
    });
    Object.assign(base, { held: readout.holds, before: readout.services, boot_id_before: facts.bootId, unattended_upgrades: readout.unattended_upgrades, disk: readout.disk, needed_gb: neededGb(downloaded ?? 0) });
    if (!verdict.ok) return { ...base, detail: verdict.reason, refused: verdict.code };
    // When unattended-upgrades patches this host, the module stays out of its way: refreshing and reading is harmless but installing would race it. A clean outcome, not a failure: waking the agent hourly to say the host looks after itself would be noise.
    if (readout.unattended_upgrades) return { ...base, ok: true, unattended_upgrades: true, held: readout.holds, detail: `unattended-upgrades is on for this host, and it was left to do the work: this run installed nothing, so the two never race. Turn it off on the host if this module should patch it instead.` };
    if (req.windowOpen && !req.windowOpen()) return { ...base, detail: "the quiet window closed while the refresh and the simulation ran: the install is deferred, and nothing was installed", refused: "deferred" };
    // Units are read with start times *before* the install, so a maintainer script's restart shows as a moved start; reading both sides afterwards would report no change.
    const beforeUnits = readout.services;
    const beforeStarts = await startTimes(c, beforeUnits);
    await c.exec(installCommand(rec.packages), TIMEOUTS.install);
    // From here the packages are installed: a read that fails afterwards is a note on a successful install, never a refusal that says nothing ran.
    Object.assign(base, { ok: true, installed: list, held: readout.holds, detail: describe({ installed: list, held: readout.holds, stopped: [], restarted: [], unattended_upgrades: readout.unattended_upgrades }) });
    try {
      const unitsAfter = parseUnits((await c.exec([...READ.units])).stdout);
      const bootAfter = (await c.exec([...READ.bootId])).stdout.trim();
      const rebootAfter = await c.probe([...READ.rebootFlag]);
      const change = serviceChange({ units: beforeUnits, starts: beforeStarts }, { units: unitsAfter, starts: await startTimes(c, unitsAfter) });
      return {
        ...base, after: unitsAfter, stopped: change.stopped, restarted: change.restarted, boot_id_after: bootAfter, reboot_needed: rebootAfter.code === 0,
        detail: describe({ installed: list, held: readout.holds, stopped: change.stopped, restarted: change.restarted, unattended_upgrades: readout.unattended_upgrades }),
      };
    } catch (e) {
      return { ...base, detail: `${base.detail}; the host's state could not be read afterwards (${stateOfError(e).detail}), so check it for a pending reboot` };
    }
  } catch (e) {
    // A set that moved is not a failed patch: it is rethrown as itself, never flattened into a refusal.
    if (e instanceof StalePatch) throw e;
    const { state, detail } = stateOfError(e);
    const code: unknown = typeof e === "object" && e !== null ? Reflect.get(e, "code") : undefined;
    return { ...base, detail: e instanceof Error && e.message ? e.message.slice(0, 500) : detail, refused: typeof code === "string" ? code : state };
  }
}

/** Each unit's start time, read one at a time (a unit that vanished answers nothing, and is not a failure). */
async function startTimes(c: Connection, units: string[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  for (const u of units) {
    // ignore: a failed read reads as none
    const r = await c.probe(START_TIME(u)).catch(() => undefined);
    out.set(u, r ? startSeconds(r.stdout) : null);
  }
  return out;
}
