// One sanitized status row per server. The row carries no key, address, user name or package list. The read half lives here too: the fixed argument lists run on a host to answer the status questions, and the pure function turning one read pass into a row; nothing a caller sends becomes argv.
import { detect, parseAptConfig, timerState, parseOsRelease, parseSimulatedUpgrade, readoutFrom, unattendedUpgrades, type OsRelease, type Readout } from "./apt.ts";
import type { Machine } from "./config.ts";
import type { Connection, ExecResult } from "./ssh.ts";

export interface StatusRow {
  name: string;
  distro: string | null;
  state: string;
  pending: number | null;
  security: number | null;
  security_known: boolean | null;
  reboot_needed: boolean | null;
  disk: { root_free_gb: number | null; boot_free_gb: number | null } | null;
  /** The host key the last read saw, when it changed: what the owner may re-pin, never an address or a key. */
  fingerprint?: string | null;
  updated_at: string | null;
}

/** The read pass. `apt-get -s upgrade` decides what would upgrade (a held package is not in it); `apt-cache policy` prints sources only when asked about names, so it is asked about exactly those (`policyArgs`). */
export const READ = {
  osRelease: ["cat", "/etc/os-release"],
  simulatedUpgrade: ["apt-get", "-s", "upgrade"],
  holds: ["apt-mark", "showhold"],
  units: ["systemctl", "list-units", "--type=service", "--state=running", "--no-legend", "--plain"],
  // `/` and `/boot` are separate probes: a host without its own `/boot` still answers for `/`, and `df`'s non-zero exit for the missing path is an answer, not a failure.
  diskRoot: ["df", "-Pk", "/"],
  diskBoot: ["df", "-Pk", "/boot"],
  bootId: ["cat", "/proc/sys/kernel/random/boot_id"],
  rebootFlag: ["test", "-f", "/var/run/reboot-required"],
  rebootPkgs: ["cat", "/var/run/reboot-required.pkgs"],
  unattendedUnit: ["systemctl", "is-enabled", "unattended-upgrades"],
  timerEnabled: ["systemctl", "is-enabled", "apt-daily-upgrade.timer"],
  timerActive: ["systemctl", "is-active", "apt-daily-upgrade.timer"],
  aptConfig: ["apt-config", "dump"],
  // The ESM-apps packages the suite test cannot see; not on every host, so a missing tool is simply no answer.
  securityStatus: ["ubuntu-security-status", "--format", "json"],
} as const;

export function parseDf(text: string): { root_free_gb: number | null; boot_free_gb: number | null } {
  const out: { root_free_gb: number | null; boot_free_gb: number | null } = { root_free_gb: null, boot_free_gb: null };
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 6 || f[0] === "Filesystem") continue;
    const avail = Number(f[3]);
    if (!Number.isFinite(avail)) continue;
    const gb = Math.round((avail / 1024 / 1024) * 100) / 100;
    if (f[5] === "/") out.root_free_gb = gb;
    else if (f[5] === "/boot") out.boot_free_gb = gb;
  }
  return out;
}

export type Checked =
  | { ok: true; readout: Readout; fingerprint?: string; first_pinned?: boolean }
  | { ok: false; state: string; detail: string };

const FAILED = "failed";

const field = (o: unknown, k: string): unknown => (typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined);

export function stateOfError(e: unknown): { state: string; detail: string } {
  if (field(e, "name") === "HostKeyChanged") {
    // The presented key is carried as a field, not left to a regex over a truncated message: it is what the re-pin names.
    const seen = field(e, "seen");
    const detail = typeof seen === "string" && seen ? `the host presented ${seen}: nothing ran` : String(field(e, "message") ?? e).slice(0, 300);
    return { state: "host-key-changed", detail };
  }
  const msg = String(field(e, "message") ?? e);
  if (/login refused/i.test(msg)) return { state: "login-refused", detail: msg.slice(0, 300) };
  if (/no-passwordless-sudo/i.test(msg)) return { state: "no-passwordless-sudo", detail: msg.slice(0, 300) };
  if (/unreachable|timed out|Connection/i.test(msg)) return { state: "unreachable", detail: msg.slice(0, 300) };
  return { state: FAILED, detail: msg.slice(0, 300) };
}

/** One host read pass: the raw answers every consumer (the page's check, a plan, a patch run) turns into a `Readout`. `state` is read only when asked: a plan needs the set, disk and boot ID, not the services, the reboot packages or unattended-upgrades (and has a 30 s deadline). */
export interface Facts {
  os: OsRelease;
  simulated: string;
  policy: string;
  holds: string;
  disk: { root_free_gb: number | null; boot_free_gb: number | null };
  bootId: string;
  rebootFlag: boolean;
  securityStatus?: string | undefined;
  state?: { units: string; rebootPkgs: string; unattended: "on" | "off" | "unknown"; unattendedProbe: ExecResult };
}

export async function readFacts(c: Connection, o: { state: boolean }): Promise<Facts | { unsupported: string }> {
  // os-release first, deciding the family before any family-specific command: a Fedora host has no apt-cache, so asking would report `failed` where the answer is `unsupported`.
  const os = parseOsRelease((await c.exec([...READ.osRelease])).stdout);
  const family = detect(os);
  if ("unsupported" in family) return family;
  const simulated = await c.exec([...READ.simulatedUpgrade]);
  const names = [...new Set(parseSimulatedUpgrade(simulated.stdout).map((p) => p.name))].sort();
  // `apt-cache policy` prints sources only when asked about names, so it is asked about exactly those.
  const policy = names.length ? await c.exec(["apt-cache", "policy", ...names]) : { stdout: "" };
  const holds = await c.probe([...READ.holds]);
  // Free space is optional: most cloud images have no separate `/boot` and `df` exits non-zero for it. Each mount is probed alone; one the host didn't answer stays null.
  const dfRoot = await c.probe([...READ.diskRoot]);
  const dfBoot = await c.probe([...READ.diskBoot]);
  const bootId = (await c.exec([...READ.bootId])).stdout.trim();
  const rebootFlag = (await c.probe([...READ.rebootFlag])).code === 0;
  const securityStatus = await c.probe([...READ.securityStatus]);
  const facts: Facts = {
    os, simulated: simulated.stdout, policy: policy.stdout, holds: holds.code === 0 ? holds.stdout : "",
    disk: { root_free_gb: parseDf(dfRoot.stdout).root_free_gb, boot_free_gb: parseDf(dfBoot.stdout).boot_free_gb },
    bootId, rebootFlag, securityStatus: securityStatus.code === 0 ? securityStatus.stdout : undefined,
  };
  if (!o.state) return facts;
  const units = await c.exec([...READ.units]);
  const rebootPkgs = await c.probe([...READ.rebootPkgs]);
  // The effective setting decides: `apt-config dump` shows what APT will do after every drop-in. `systemctl is-enabled` is only the fallback and its exit status is read with its words: enabled is 0, disabled/masked/not-found are non-zero, an absent unit (empty stdout, "not found") is off; any other failure stays unknown, never a false "on".
  const aptConfig = await c.exec([...READ.aptConfig]);
  const unattendedProbe = await c.probe([...READ.unattendedUnit]);
  const timer = timerState(await c.probe([...READ.timerEnabled]), await c.probe([...READ.timerActive]));
  return { ...facts, state: { units: units.stdout, rebootPkgs: rebootPkgs.code === 0 ? rebootPkgs.stdout : "", unattended: unattendedUpgrades(parseAptConfig(aptConfig.stdout), unattendedProbe, timer), unattendedProbe } };
}

/** The one reading of a pass: what is upgradable (and which of it is security), the services, disk, boot ID and the reboot and unattended-upgrades answers. A pass without `state` reports unattended-upgrades off. */
export function readoutOf(f: Facts): Readout {
  const r = readoutFrom({
    os: f.os, policy: f.policy, simulated: f.simulated, holds: f.holds, units: f.state?.units ?? "",
    rebootRequired: f.rebootFlag || !!f.state?.rebootPkgs.trim(),
    freeRootGb: f.disk.root_free_gb, freeBootGb: f.disk.boot_free_gb, bootId: f.bootId,
    unattendedUpgrades: f.state ? (f.state.unattended === "unknown" ? null : f.state.unattended === "on") : false,
    securityStatus: f.securityStatus,
  });
  if ("unsupported" in r) throw new Error(r.unsupported);
  return r;
}

export async function readHost(c: Connection, pin?: { fingerprint: string; firstPinned: boolean }): Promise<Checked> {
  try {
    const facts = await readFacts(c, { state: true });
    if ("unsupported" in facts) return { ok: false, state: "unsupported", detail: facts.unsupported };
    // Every run reports the fingerprint it used, so a pin that is not the one the owner expected is visible in the report.
    return { ok: true, readout: readoutOf(facts), ...(pin ? { fingerprint: pin.fingerprint, first_pinned: pin.firstPinned } : {}) };
  } catch (e) {
    const { state, detail } = stateOfError(e);
    return { ok: false, state, detail };
  }
}

/** The fingerprint a failed read saw when the host presented a different key: the page offers a re-pin only with a key the owner was shown, never from an ssh message's text. */
function fingerprintOf(checked: { state: string; detail: string }): string | null {
  if (checked.state !== "host-key-changed") return null;
  const m = /presented (SHA256:[A-Za-z0-9+/]{43})/.exec(checked.detail);
  return m ? m[1]! : null;
}

export function rowOf(machine: Machine, checked: Checked, at: string): StatusRow {
  if (!checked.ok) {
    // A changed key's row keeps the presented fingerprint, which the page offers to re-pin; without it the recovery has nothing safe to name.
    const seen = fingerprintOf(checked);
    return { name: machine.name, distro: null, state: checked.state, pending: null, security: null, security_known: null, reboot_needed: null, disk: null, ...(seen ? { fingerprint: seen } : {}), updated_at: at };
  }
  const r = checked.readout;
  return {
    name: machine.name,
    distro: r.distro,
    state: "ok",
    pending: r.upgradable.length,
    security: r.security.length,
    security_known: r.security_known,
    reboot_needed: r.reboot_needed,
    disk: r.disk,
    updated_at: at,
  };
}
