// The one distro adapter: Ubuntu LTS and Debian stable only. One read pass answers: what is upgradable, which are security updates, is a reboot needed, which services run.
// Read-only until `install`; every answer is parsed from recorded text, so the logic is tested on fixtures.
// A package is a security update when the *candidate's* suite ends `-security` (jammy-security, bookworm-security): apt's Origin is `Ubuntu`/`Debian` and never ends that way.
// Cross-checked with `ubuntu-security-status --format json` where present (it also reports ESM-apps packages). Limit, said in every report: a fix backported into a normal archive is not flagged.
import { createHash } from "node:crypto";

/** The families this build speaks. Anything else is `unsupported`, with no probing and no best-effort. */
type Family = "ubuntu-lts" | "debian-stable";

export interface OsRelease {
  ID: string;
  VERSION_ID?: string | undefined;
  VERSION_CODENAME?: string | undefined;
  PRETTY_NAME?: string | undefined;
}

export function parseOsRelease(text: string): OsRelease {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    out[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1").trim();
  }
  return { ID: out.ID ?? "", VERSION_ID: out.VERSION_ID, VERSION_CODENAME: out.VERSION_CODENAME, PRETTY_NAME: out.PRETTY_NAME };
}

/** Debian's released stable codenames (a new stable adds its name and fixture). `forky` is testing, refused like any testing or unstable host. */
const DEBIAN_STABLE = new Set(["bookworm", "trixie"]);

/** The family a host is, or why not: Ubuntu must be an even-year `.04` LTS, Debian a released stable by codename (`VERSION_ID` alone says `12` for what a stable names today). */
export function detect(os: OsRelease): { family: Family } | { unsupported: string } {
  if (os.ID === "ubuntu") {
    const v = os.VERSION_ID ?? "";
    return /^\d+\.04$/.test(v) && Number(v.split(".")[0]) % 2 === 0
      ? { family: "ubuntu-lts" }
      : { unsupported: `Ubuntu ${v || "of no known version"}: only LTS releases (an even-year .04) are supported` };
  }
  if (os.ID === "debian") {
    const c = (os.VERSION_CODENAME ?? "").toLowerCase();
    return DEBIAN_STABLE.has(c)
      ? { family: "debian-stable" }
      : { unsupported: `Debian ${c || os.VERSION_ID || "of no known version"}: only a released stable is supported` };
  }
  return { unsupported: `${os.PRETTY_NAME || os.ID || "this host"}: only Ubuntu LTS and Debian stable are supported` };
}

interface Upgradable {
  name: string;
  version: string;
  suite: string;
}

/** `apt-cache policy` as one record per package: its candidate version and the suites of its candidate entries. */
export function parsePolicy(text: string): Map<string, { installed?: string | undefined; candidate?: string | undefined; suites: string[] }> {
  const out = new Map<string, { installed?: string | undefined; candidate?: string | undefined; versions: Map<string, string[]> }>();
  let pkg: { installed?: string | undefined; candidate?: string | undefined; versions: Map<string, string[]> } | undefined;
  let version: string | undefined;
  for (const raw of text.split("\n")) {
    // A package header: `libc6:` or, for a foreign architecture, `libc6:i386:`. Matched before the version line, which `libc6:i386:` would otherwise read as; the qualifier is kept.
    const head = /^([A-Za-z0-9][A-Za-z0-9+._-]*(?::[a-z0-9][a-z0-9-]*)?):\s*$/.exec(raw);
    if (head) { pkg = { versions: new Map() }; version = undefined; out.set(head[1]!, pkg); continue; }
    if (!pkg) continue;
    const inst = /^\s+Installed:\s*(\S+)/.exec(raw);
    if (inst) { pkg.installed = inst[1]!; continue; }
    const cand = /^\s+Candidate:\s*(\S+)/.exec(raw);
    if (cand) { pkg.candidate = cand[1]!; continue; }
    const v = /^\s+(?:\*\*\*\s+)?(\S+)\s+\d+\s*$/.exec(raw);
    if (v) { version = v[1]!; if (!pkg.versions.has(version)) pkg.versions.set(version, []); continue; }
    const r = /^\s+\d+\s+\S+\s+([a-z][a-z0-9-]*)\/[a-z0-9-]+\s+\S+\s+Packages/.exec(raw);
    if (r && version) pkg.versions.get(version)!.push(r[1]!);
  }
  // The candidate's own suites are the ones that count: an older version's security suite must not mark a normal-archive candidate.
  return new Map([...out].map(([name, p]) => [name, { installed: p.installed, candidate: p.candidate, suites: [...(p.versions.get(p.candidate ?? "") ?? [])] }]));
}

export function parseSimulatedUpgrade(text: string): Upgradable[] {
  const out: Upgradable[] = [];
  for (const line of text.split("\n")) {
    const m = /^Inst (\S+) (?:\[[^\]]*\] )?\((\S+)/.exec(line.trim());
    if (m) out.push({ name: m[1]!, version: m[2]!.replace(/,$/, ""), suite: "" });
  }
  return out;
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseSecurityStatus(text: string): { esm_apps: string[]; total: number } | undefined {
  try {
    // Three shapes: the Ubuntu Pro client's `packages` list (`package`, `service_name: "esm-apps"`), the older `packages_detail` (`name`, `is_esm_app`), and `packages` in that second shape. Anything else is "no answer", never a crash.
    const v: unknown = JSON.parse(text);
    if (!isMap(v)) return undefined;
    const list = [v.packages, v.packages_detail].flatMap((x) => (Array.isArray(x) ? x : []));
    const esm = list.flatMap((p: unknown) => {
      if (!isMap(p)) return [];
      const n = p.package ?? p.name;
      const isEsm = p.is_esm_app === true || p.service_name === "esm-apps" || p.service_name === "esm-infra";
      return isEsm && typeof n === "string" && n ? [n] : [];
    });
    const summary = isMap(v.summary) && isMap(v.summary.packages) ? v.summary.packages.security : undefined;
    return { esm_apps: esm, total: Number(summary ?? esm.length) };
  } catch {
    return undefined;
  }
}

export function parseUnits(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    const m = /^\s*(\S+\.service)\s+\S+\s+\S+\s+\S+/.exec(line);
    if (m) out.add(m[1]!);
  }
  return [...out].sort();
}

export function parseHolds(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean).sort();
}

/** `apt-config dump` as key -> value (`APT::Periodic::Unattended-Upgrade "1";` is `1`). First listing of a key wins. */
export function parseAptConfig(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^([A-Za-z0-9_:/-]+)\s+"([^"]*)";\s*$/.exec(line.trim());
    if (m && !out.has(m[1]!)) out.set(m[1]!, m[2]!);
  }
  return out;
}

type UnattendedUpgrades = "on" | "off" | "unknown";

export type TimerState = "runs" | "stopped" | "unknown";

/** Whether the periodic job (`apt-daily-upgrade.timer`) can run: enabled or active. Disabled, masked or missing and not active is stopped; any other answer is unknown, never a silent skip. */
export function timerState(enabled: { code: number; stdout: string; stderr?: string }, active: { code: number; stdout: string; stderr?: string }): TimerState {
  const e = enabled.stdout.trim().toLowerCase(), a = active.stdout.trim().toLowerCase();
  if ((enabled.code === 0 && e !== "") || a === "active") return "runs";
  if (/^(disabled|masked|not-found)/.test(e) || /not[- ]?found|no such file|does not exist|could not be found/i.test(enabled.stderr ?? "") || /^(inactive|failed)/.test(a)) return "stopped";
  return "unknown";
}

/**
 * Whether unattended upgrades are on. The effective APT setting decides (`APT::Periodic::Unattended-Upgrade "0"` is off even with the unit enabled); the unit's state is the fallback when `apt-config dump` lacks the key.
 * `systemctl is-enabled` exits 0 for an installed unit and non-zero for disabled/masked and for a missing one (empty stdout, "could not be found"/"No such file" on stderr). A missing unit is off;
 * any other non-zero is `unknown`, never `on`: a failed probe must not become a silent skip.
 */
export function unattendedUpgrades(config: Map<string, string>, unit: { code: number; stdout: string; stderr?: string }, timer: TimerState = "runs"): UnattendedUpgrades {
  if (config.get("APT::Periodic::Enable") === "0") return "off"; // apt's master switch: its periodic runner does nothing
  const v = config.get("APT::Periodic::Unattended-Upgrade");
  // The setting alone does nothing: the periodic job (`apt-daily-upgrade.timer`) has to be able to run it.
  if (v !== undefined) return Number(v) > 0 ? (timer === "runs" ? "on" : timer === "stopped" ? "off" : "unknown") : "off";
  const state = unit.stdout.trim().toLowerCase();
  if (/^(disabled|masked|not-found)/.test(state)) return "off";
  if (unit.code === 0) return state ? (timer === "runs" ? "on" : timer === "stopped" ? "off" : "unknown") : "unknown";
  // A missing unit is a host where this module does the patching. Only a diagnostic naming the unit as missing counts: `Failed to get unit file state ...: Access denied` is a probe that couldn't answer and stays unknown.
  if (/not[- ]?found|no such file|does not exist|could not be found/i.test(`${state} ${unit.stderr ?? ""}`)) return "off";
  return "unknown";
}

export interface Readout {
  family: Family;
  distro: string;
  upgradable: Upgradable[];
  security: string[];
  security_known: boolean;
  reboot_needed: boolean;
  services: string[];
  holds: string[];
  disk: { root_free_gb: number | null; boot_free_gb: number | null };
  boot_id: string;
  /** `null` when the probe could not say whether the unit is on: not the same answer as off. */
  unattended_upgrades: boolean | null;
  security_note: string;
}

export const isSecuritySuite = (suite: string) => /(^|-)(security)$/.test(suite.trim().toLowerCase());

/** The upgradable set (installed != candidate) and which are security. `planned` is what `apt-get -s upgrade` said it would upgrade: apt decides what is upgradable and held back, the policy table only where the candidate comes from. Without it the whole table is read (a one-package fixture). */
export function classify(policy: Map<string, { installed?: string | undefined; candidate?: string | undefined; suites: string[] }>, holds: string[], esm: string[] = [], planned?: Map<string, string>): { upgradable: Upgradable[]; security: string[] } {
  const upgradable: Upgradable[] = [];
  const security: string[] = [];
  for (const [name, p] of policy) {
    if (!p.candidate || p.candidate === "(none)" || p.installed === p.candidate) continue;
    if (holds.includes(name)) continue;
    // With a planned set, a package apt would not upgrade (held, or pinned back) is not in this run's set at all.
    if (planned && planned.get(name) !== p.candidate) continue;
    const suite = p.suites.find(isSecuritySuite) ?? "";
    upgradable.push({ name, version: p.candidate, suite });
    if (suite || esm.includes(name)) security.push(name);
  }
  upgradable.sort((a, b) => a.name.localeCompare(b.name));
  security.sort();
  return { upgradable, security };
}

export function readoutFrom(i: { os: OsRelease; policy: string; simulated?: string; rebootRequired: boolean; units: string; holds?: string; securityStatus?: string | undefined; freeRootGb: number | null; freeBootGb: number | null; bootId: string; unattendedUpgrades: boolean | null }): Readout | { unsupported: string } {
  const d = detect(i.os);
  if ("unsupported" in d) return d;
  const holds = parseHolds(i.holds ?? "");
  const status = i.securityStatus ? parseSecurityStatus(i.securityStatus) : undefined;
  // `apt-get -s upgrade` says what would upgrade; the policy table (queried for those names) says where each candidate comes from. Bare `apt-cache policy` prints no packages.
  const planned = i.simulated === undefined ? undefined : new Map(parseSimulatedUpgrade(i.simulated).map((p) => [p.name, p.version]));
  const { upgradable, security } = classify(parsePolicy(i.policy), holds, status?.esm_apps ?? [], planned);
  return {
    family: d.family,
    // Debian's PRETTY_NAME stops at "Debian GNU/Linux", which cannot tell 12 from 13: the version and codename name it exactly.
    distro: d.family === "debian-stable"
      ? `Debian ${i.os.VERSION_ID ?? "?"} (${i.os.VERSION_CODENAME ?? "?"})`
      : i.os.PRETTY_NAME?.split(" ").slice(0, 2).join(" ") || d.family,
    upgradable,
    security,
    security_known: true,
    reboot_needed: i.rebootRequired,
    services: parseUnits(i.units),
    holds,
    disk: { root_free_gb: i.freeRootGb, boot_free_gb: i.freeBootGb },
    boot_id: i.bootId,
    unattended_upgrades: i.unattendedUpgrades,
    security_note: "a fix backported into a normal archive is not counted as a security update",
  };
}

// ---- The write half: an exact `name=version` list, its hash, the simulation proving the list is the whole change, and the safety reads around it. Every value comes from a host read; nothing a request wrote reaches an argument list.

export interface Planned {
  name: string;
  version: string;
}

export const word = (p: Planned) => `${p.name}=${p.version}`;

export function exactList(upgradable: Upgradable[], security: string[], mode: "security" | "full"): Planned[] {
  const pick = mode === "security" ? new Set(security) : undefined;
  return upgradable
    .filter((p) => !pick || pick.has(p.name))
    .map((p) => ({ name: p.name, version: p.version }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** The hash a record carries: over the whole sorted `name=version` list, so it changes when anything in the set does. */
export function listHash(list: string[]): string {
  return createHash("sha256").update([...list].sort().join("\n")).digest("hex");
}

/** The install's core words: `--only-upgrade`, never `upgrade`/`dist-upgrade`, non-interactive, lock waited out. One builder for the plan (`-s`), the estimate (`--print-uris`) and the install, so they can't disagree about the list. */
function aptInstallArgv(list: string[], mode?: "-s" | "--print-uris"): string[] {
  return [
    "apt-get", ...(mode ? [mode] : []), "install", "--only-upgrade", "-y",
    "-o", "DPkg::Lock::Timeout=600",
    "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold",
    ...list,
  ];
}

export const installArgv = (list: string[], simulate = false) => aptInstallArgv(list, simulate ? "-s" : undefined);

/**
 * The download estimate's words: `--print-uris` in place of `-s`, because `apt-get -s` prints no `Need to get … of archives.` line (apt 2.8.4, 3.3.6); `-s` proves the plan, this answers the space and changes nothing.
 * `C` is part of the environment: apt localizes `Need to get`, and a host whose locale the SSH session doesn't carry would print another language. `LANG` and `LANGUAGE` too: `LANGUAGE` with `LC_ALL=C` still routes through gettext on some builds.
 */
export const estimateArgv = (list: string[]) => aptInstallArgv(list, "--print-uris");

/** The two lock guards: apt waits for the dpkg lock up to its timeout and `flock -w 600` holds the lock file, so a concurrent unattended-upgrades run is waited out, never raced; past the bound it fails as a lock timeout. */
export const LOCKED = ["flock", "-w", "600", "-x", "/var/lib/dpkg/lock-frontend"];

/** `sudo -n` (never a prompt: no passwordless sudo fails as no-passwordless-sudo), then `flock` on the dpkg lock, then the non-interactive environment. `sudo` precedes `flock`: the lock file is root's. */
export const installCommand = (list: string[], simulate = false) => ["sudo", "-n", ...LOCKED, "env", "DEBIAN_FRONTEND=noninteractive", ...installArgv(list, simulate)];

/**
 * The estimate takes no lock: `apt-get --print-uris` reads and writes no dpkg state and answers while another run holds `/var/lib/dpkg/lock-frontend`, so queuing behind `flock` would make planning
 * wait out a running patch past the kernel's 30 s plan deadline. The lock stays on the install and the simulation.
 */
export const estimateCommand = (list: string[]) => ["sudo", "-n", "env", "LC_ALL=C", "LANG=C", "LANGUAGE=C", "DEBIAN_FRONTEND=noninteractive", ...estimateArgv(list)];

/** `apt-get update`, the same two lock guards as the install so a concurrent unattended-upgrades run is waited out. `Error-Mode=any`: one source that fails to refresh fails the whole refresh, so a stale index is never read as current. */
export const UPDATE_ARGV = ["sudo", "-n", ...LOCKED, "apt-get", "update", "-o", "DPkg::Lock::Timeout=600", "-o", "APT::Update::Error-Mode=any"];

interface SimLine {
  action: "install" | "upgrade" | "downgrade" | "remove";
  name: string;
  version?: string;
}

/** `apt-get -s install --only-upgrade …`, read two ways: the summary blocks (NEW installed, REMOVED, DOWNGRADED, upgraded) and the per-package `Inst`/`Remv`/`Purg` lines. A package in the first three, or an `Inst`/`Remv` outside the list, is a plan that is not what it claimed. */
export function parseSimulation(text: string): SimLine[] {
  const out: SimLine[] = [];
  // apt puts the adjective in different places (`NEW packages will be installed`, `packages will be REMOVED`), so the verb decides.
  const block = /^The following (?:[A-Z]+ )?packages will be (installed|upgraded|removed|downgraded):/i;
  const names = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
  let pending: SimLine["action"] | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    const head = block.exec(line);
    if (head) {
      const v = head[1]!.toLowerCase();
      pending = v === "installed" ? "install" : v === "upgraded" ? "upgrade" : v === "removed" ? "remove" : v === "downgraded" ? "downgrade" : undefined;
      for (const n of names(line.slice(head[0].length))) out.push({ action: pending!, name: n });
      if (line.trim().endsWith(":")) continue;
      if (line.trim().endsWith(".")) pending = undefined;
      continue;
    }
    if (pending && /^[a-z0-9][a-z0-9+.:-]*(\s+[a-z0-9][a-z0-9+.:-]*)*$/.test(line.trim())) {
      for (const n of names(line)) out.push({ action: pending, name: n });
      continue;
    }
    pending = undefined;
    const inst = /^Inst (\S+) \[[^\]]*\] \((\S+)/.exec(line.trim());
    if (inst) { out.push({ action: "upgrade", name: inst[1]!, version: inst[2]!.replace(/,$/, "") }); continue; }
    const instNew = /^Inst (\S+) \((\S+)/.exec(line.trim());
    if (instNew) { out.push({ action: "install", name: instNew[1]!, version: instNew[2]!.replace(/,$/, "") }); continue; }
    const rem = /^(?:Remv|Purg) (\S+)/.exec(line.trim());
    if (rem) out.push({ action: "remove", name: rem[1]! });
  }
  return out;
}

/** What the simulation does outside the approved list: any install, removal or downgrade, and any upgrade not in the list or at another version. Empty means the list is the whole change. */
export function simulationProblems(lines: SimLine[], list: string[]): string[] {
  const want = new Map(list.map((w) => { const i = w.indexOf("="); return [w.slice(0, i), w.slice(i + 1)]; }));
  const out = new Set<string>();
  for (const l of lines) {
    if (l.action === "install") out.add(`${l.name} would be installed, and it is not on the list`);
    else if (l.action === "remove") out.add(`${l.name} would be removed`);
    else if (l.action === "downgrade") out.add(`${l.name} would be downgraded`);
    else if (!want.has(l.name)) out.add(`${l.name} would be upgraded, and it is not on the list`);
    else if (l.version && want.get(l.name) !== l.version) out.add(`${l.name} would go to ${l.version}, not ${want.get(l.name)}`);
  }
  return [...out].sort();
}

/**
 * `Need to get 12.3 MB of archives.` as bytes, or `null` with no estimate. With a partly cached list the line is `0 B/2069 kB`: the space needed is the archives' total
 * (the figure after the slash), since unpacking a cached package fills the disk the same; reading the remaining-download half would pass a host with no room for a fully cached upgrade.
 */
export function downloadEstimate(text: string): number | null {
  // apt groups thousands with a comma (`900,000 kB`) and both halves carry their own unit.
  const m = /Need to get ([0-9][0-9,.]*)\s*(B|kB|MB|GB)(?:\/([0-9][0-9,.]*)\s*(B|kB|MB|GB))? of archives\./i.exec(text);
  if (!m) return null;
  const UNITS: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };
  const toBytes = (n: string, unit: string) => {
    const v = Number(n.replace(/,/g, ""));
    const size = UNITS[unit.toUpperCase()];
    return Number.isFinite(v) && size !== undefined ? Math.round(v * size) : null;
  };
  return toBytes(m[3] ?? m[1]!, m[4] ?? m[2]!);
}

export const neededGb = (downloadBytes: number) => Math.max(1, (downloadBytes / 1024 ** 3) * 2);

/** The disk guard, both mounts: free space on `/` and on `/boot` must each be at least `needed`. A mount the host did not answer (`/boot` inside `/` on most cloud images) is not a refusal. Returns the numbers for the refusal message. */
export function diskVerdict(disk: { root_free_gb: number | null; boot_free_gb: number | null }, downloadBytes: number): { ok: true; needed: number } | { ok: false; needed: number; reason: string } {
  const needed = neededGb(downloadBytes);
  const low = (["root", "boot"] as const).filter((k) => { const v = disk[`${k}_free_gb`]; return v != null && v < needed; });
  if (!low.length) return { ok: true, needed };
  const said = low.map((k) => `${disk[`${k}_free_gb`]} GB free on ${k === "root" ? "/" : "/boot"}`).join(", ");
  return { ok: false, needed, reason: `not enough space: ${said}, and this run needs ${Math.round(needed * 100) / 100} GB (the larger of 1 GB and twice the ${Math.round((downloadBytes / 1024 ** 2) * 10) / 10} MB download)` };
}

/** The release guard: a `libc6` major.minor or `base-files` leading-version change is a codename jump, not a patch, so the run stops and reports. `installed` is from the policy table. */
export function releaseJumps(list: Planned[], installed: Map<string, string | undefined>): string[] {
  const out: string[] = [];
  for (const p of list) {
    const was = installed.get(p.name);
    if (!was) continue;
    if (p.name === "libc6") {
      const a = /^(\d+)\.(\d+)/.exec(was), b = /^(\d+)\.(\d+)/.exec(p.version);
      if (a && b && (a[1] !== b[1] || a[2] !== b[2])) out.push(`libc6 ${was} → ${p.version}`);
    } else if (p.name === "base-files") {
      const a = /^(\d+)/.exec(was), b = /^(\d+)/.exec(p.version);
      if (a && b && a[1] !== b[1]) out.push(`base-files ${was} → ${p.version}`);
    }
  }
  return out;
}
