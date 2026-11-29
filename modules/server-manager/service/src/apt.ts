// The one distro adapter (spec §5): Ubuntu LTS and Debian stable, and nothing else. One read pass answers four questions: what is
// upgradable, which of those are security updates, is a reboot needed, and which services are running. Every function here is
// read-only until `install` (slice 3), and every answer is parsed from text this file recorded, so the logic is tested on
// fixtures rather than a live host.
//
// A package is a security update when the *candidate's* suite ends `-security` (jammy-security, bookworm-security): apt's
// Origin is `Ubuntu` or `Debian` and never ends that way, so Origin is not the test. Cross-checked with
// `ubuntu-security-status --format json` where the host has it, which also reports ESM-apps packages the suite test can't see.
// Honest limit, said in every report: a fix backported into a normal archive is not flagged as security.
import { createHash } from "node:crypto";

/** The families this build speaks. Anything else is `unsupported`, with no probing and no best-effort. */
export type Family = "ubuntu-lts" | "debian-stable";

export interface OsRelease {
  ID: string;
  VERSION_ID?: string;
  VERSION_CODENAME?: string;
  PRETTY_NAME?: string;
}

/** `os-release`'s KEY=value lines (`/etc/os-release`), unquoted. */
export function parseOsRelease(text: string): OsRelease {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    out[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1").trim();
  }
  return { ID: out.ID ?? "", VERSION_ID: out.VERSION_ID, VERSION_CODENAME: out.VERSION_CODENAME, PRETTY_NAME: out.PRETTY_NAME };
}

/**
 * Debian's released stable codenames (a new stable adds its name here and its fixture; nothing else in the adapter changes).
 * `forky` is testing today, not a released stable: it is refused like any other testing or unstable host (§5).
 */
const DEBIAN_STABLE = new Set(["bookworm", "trixie"]);

/**
 * Which family a host is, and why not when it is none: Ubuntu must be an even-year `.04` LTS (24.04, not 24.10), Debian must be a
 * released stable by codename (`VERSION_ID` alone also says `12`, which is what a stable names today, so the codename decides).
 */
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

/** One upgradable package, with the version apt would install and (when known) the suite that version comes from. */
export interface Upgradable {
  name: string;
  version: string;
  suite: string;
}

/**
 * `apt-cache policy` as one record per package: its candidate version and the suites of its candidate entries.
 *
 * ```
 * libc6:
 *   Installed: 2.35-0ubuntu3.8
 *   Candidate: 2.35-0ubuntu3.9
 *   Version table:
 *  *** 2.35-0ubuntu3.8 500
 *         500 http://archive.ubuntu.com/ubuntu jammy/main amd64 Packages
 *             100 /var/lib/dpkg/status
 *      2.35-0ubuntu3.9 500
 *         500 http://security.ubuntu.com/ubuntu jammy-security/main amd64 Packages
 * ```
 */
export function parsePolicy(text: string): Map<string, { installed?: string; candidate?: string; suites: string[] }> {
  const out = new Map<string, { installed?: string; candidate?: string; versions: Map<string, string[]> }>();
  let pkg: { installed?: string; candidate?: string; versions: Map<string, string[]> } | undefined;
  let version: string | undefined;
  for (const raw of text.split("\n")) {
    // A package header: `libc6:` and, for a foreign architecture, `libc6:i386:`. It is matched before the version line below,
    // because `libc6:i386:` would otherwise read as a version. The qualifier is kept, so the name is the package apt knows.
    const head = /^([A-Za-z0-9][A-Za-z0-9+._-]*(?::[a-z0-9][a-z0-9-]*)?):\s*$/.exec(raw);
    if (head) { pkg = { versions: new Map() }; version = undefined; out.set(head[1]!, pkg); continue; }
    if (!pkg) continue;
    const inst = /^\s+Installed:\s*(\S+)/.exec(raw);
    if (inst) { pkg.installed = inst[1]; continue; }
    const cand = /^\s+Candidate:\s*(\S+)/.exec(raw);
    if (cand) { pkg.candidate = cand[1]; continue; }
    // A version line: ` *** 2.39-0ubuntu8.3 500` or `     2.39-0ubuntu8.5 500`. The `***` marks the installed one.
    const v = /^\s+(?:\*\*\*\s+)?(\S+)\s+\d+\s*$/.exec(raw);
    if (v) { version = v[1]; if (!pkg.versions.has(version)) pkg.versions.set(version, []); continue; }
    // A release line under a version: `     500 http://…/ubuntu noble-security/main amd64 Packages`.
    const r = /^\s+\d+\s+\S+\s+([a-z][a-z0-9-]*)\/[a-z0-9-]+\s+\S+\s+Packages/.exec(raw);
    if (r && version) pkg.versions.get(version)!.push(r[1]!);
  }
  // The candidate's own suites are the ones that count: an older version's security suite must not mark a normal-archive candidate.
  return new Map([...out].map(([name, p]) => [name, { installed: p.installed, candidate: p.candidate, suites: [...(p.versions.get(p.candidate ?? "") ?? [])] }]));
}

/** `apt-get -s upgrade` / `apt list --upgradable` as `name version` pairs. */
export function parseSimulatedUpgrade(text: string): Upgradable[] {
  const out: Upgradable[] = [];
  for (const line of text.split("\n")) {
    const m = /^Inst (\S+) (?:\[[^\]]*\] )?\((\S+)/.exec(line.trim());
    if (m) out.push({ name: m[1]!, version: m[2]!.replace(/,$/, ""), suite: "" });
  }
  return out;
}

/** `ubuntu-security-status --format json`: ESM-apps packages the suite test cannot see. */
export function parseSecurityStatus(text: string): { esm_apps: string[]; total: number } | undefined {
  /** One package entry, in any of the shapes the Ubuntu tools print. */
  type Pkg = { name?: string; package?: string; is_esm_app?: boolean; service_name?: string };
  try {
    // Three shapes, all read: the Ubuntu Pro client's `packages` list (`package`, `service_name: "esm-apps"`), the older
    // `packages_detail` list (`name`, `is_esm_app`), and a list written as `packages` in that second shape. Anything else is
    // "no answer", never a crash inside a read.
    const v = JSON.parse(text) as { packages?: unknown; packages_detail?: unknown; summary?: { packages?: { security?: number } } };
    const list: Pkg[] = [v.packages, v.packages_detail].flatMap((x) => (Array.isArray(x) ? (x as Pkg[]) : []));
    const name = (p: Pkg) => p?.package ?? p?.name;
    const esm = list.flatMap((p) => {
      const n = name(p);
      const isEsm = p?.is_esm_app === true || p?.service_name === "esm-apps" || p?.service_name === "esm-infra";
      return isEsm && n ? [n] : [];
    });
    return { esm_apps: esm, total: Number(v.summary?.packages?.security ?? esm.length) };
  } catch {
    return undefined;
  }
}

/** `/var/run/reboot-required`, and the packages that asked for it (its `.pkgs` companion), if the host wrote one. */
export function parseRebootRequired(exists: boolean, pkgsText?: string): boolean {
  return exists || !!pkgsText?.trim();
}

/** `systemctl list-units --type=service --state=running --no-legend --plain`: the running units, sorted, unit name only. */
export function parseUnits(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    const m = /^\s*(\S+\.service)\s+\S+\s+\S+\s+\S+/.exec(line);
    if (m) out.add(m[1]!);
  }
  return [...out].sort();
}

/** `apt-mark showhold`: packages the owner pinned; never upgraded, and named in the report. */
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

/** What `systemctl is-enabled` answered, or that its answer could not be understood. */
export type UnattendedUpgrades = "on" | "off" | "unknown";

/**
 * Whether unattended upgrades are actually on. The effective APT setting decides: an owner who sets
 * `APT::Periodic::Unattended-Upgrade "0"` has turned it off even while the unit is enabled and `20auto-upgrades` is still there.
 * The unit's state is only the fallback for a host whose `apt-config dump` does not carry the key.
 *
 * The unit probe's exit status is part of the answer. `systemctl is-enabled` exits 0 for an installed unit (enabled/static/…),
 * and non-zero for disabled/masked *and* for a unit that is not installed; the latter prints an empty stdout and a "could not be
 * found"/"No such file or directory" diagnostic on stderr. An absent unit is off. Any other non-zero answer is `unknown`, never
 * `on`: a probe that failed for another reason must not become a silent skip.
 */
export function unattendedUpgrades(config: Map<string, string>, unit: { code: number; stdout: string; stderr?: string }): UnattendedUpgrades {
  if (config.get("APT::Periodic::Enable") === "0") return "off"; // apt's master switch: its periodic runner does nothing
  const v = config.get("APT::Periodic::Unattended-Upgrade");
  if (v !== undefined) return Number(v) > 0 ? "on" : "off";
  const state = unit.stdout.trim().toLowerCase();
  if (/^(disabled|masked|not-found)/.test(state)) return "off";
  if (unit.code === 0) return state ? "on" : "unknown";
  // A unit that does not exist is not a failed probe: it is a host where this module does the patching. Only a diagnostic that
  // names the unit as missing counts: `Failed to get unit file state ...: Access denied` is a probe that could not answer, not an
  // absent unit, and must stay unknown.
  if (/not[- ]?found|no such file|does not exist|could not be found/i.test(`${state} ${unit.stderr ?? ""}`)) return "off";
  return "unknown";
}

/** What one read pass saw, as the report and the status row use it. */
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
  /** The one honest limit, said once: backported fixes in a normal archive are not flagged as security. */
  security_note: string;
}

/** Is this package's candidate from a security suite: any suite ending `-security`, or `stable-security`. */
export const isSecuritySuite = (suite: string) => /(^|-)(security)$/.test(suite.trim().toLowerCase());

/**
 * From the policy table: the upgradable set (installed != candidate), and which of them are security. `planned` is the set
 * `apt-get -s upgrade` said it would upgrade (`name -> version`): apt decides *what* is upgradable and held back, and the policy
 * table decides only *where the candidate comes from*. Without `planned` the whole table is read, for a fixture of one package.
 */
export function classify(policy: Map<string, { installed?: string; candidate?: string; suites: string[] }>, holds: string[], esm: string[] = [], planned?: Map<string, string>): { upgradable: Upgradable[]; security: string[] } {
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

/** The readout built from one recorded read pass (the fixtures are exactly these inputs). */
export function readoutFrom(i: { os: OsRelease; policy: string; simulated?: string; rebootRequired: boolean; units: string; holds?: string; securityStatus?: string; freeRootGb: number | null; freeBootGb: number | null; bootId: string; unattendedUpgrades: boolean | null }): Readout | { unsupported: string } {
  const d = detect(i.os);
  if ("unsupported" in d) return d;
  const holds = parseHolds(i.holds ?? "");
  const status = i.securityStatus ? parseSecurityStatus(i.securityStatus) : undefined;
  // `apt-get -s upgrade` says what apt would upgrade; the policy table (queried for those names) says where each candidate comes
  // from. Bare `apt-cache policy` prints pin priorities and no packages, so the policy read alone can never say what is pending.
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
    reboot_needed: parseRebootRequired(i.rebootRequired),
    services: parseUnits(i.units),
    holds,
    disk: { root_free_gb: i.freeRootGb, boot_free_gb: i.freeBootGb },
    boot_id: i.bootId,
    unattended_upgrades: i.unattendedUpgrades,
    security_note: "a fix backported into a normal archive is not counted as a security update",
  };
}

// ---- The write half (§5 `plan` and `install`, §11's rules): an exact `name=version` list, its hash, the simulation that proves
// ---- the list is the whole change, and the safety reads around it. Every value here comes from a read of the host; nothing a
// ---- request wrote reaches an argument list.

/** One package to install: the name apt knows and the exact candidate version the last read showed. */
export interface Planned {
  name: string;
  version: string;
}

/** A `name=version` word as §11 builds it: a package name apt accepts, `=`, and a version apt accepts. */
export const PACKAGE_WORD = /^[a-z0-9][a-z0-9+.-]{0,199}=[A-Za-z0-9.+~:-]{1,200}$/;

export const word = (p: Planned) => `${p.name}=${p.version}`;

/** The record's package set: `security` is the subset whose candidate is from a security suite; `full` is every upgradable one. */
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

/**
 * The install's core words: `--only-upgrade`, never `upgrade` or `dist-upgrade`, non-interactive, the lock waited out. One builder
 * for all three calls, so the plan, the estimate and the install can never disagree about the list or the `-o` words: `-s` adds the
 * simulation, `--print-uris` the download estimate, and neither the real install.
 */
function aptInstallArgv(list: string[], mode?: "-s" | "--print-uris"): string[] {
  return [
    "apt-get", ...(mode ? [mode] : []), "install", "--only-upgrade", "-y",
    "-o", "DPkg::Lock::Timeout=600",
    "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold",
    ...list,
  ];
}

/** The install (§11.1-2). */
export const installArgv = (list: string[], simulate = false) => aptInstallArgv(list, simulate ? "-s" : undefined);

/**
 * The download estimate's words (§11.3): the same install words with `--print-uris` in place of `-s`, so apt resolves the same plan
 * and prints `Need to get … of archives.` `apt-get -s` does not print that line on any apt tested (2.8.4 on Ubuntu 24.04, 3.3.6 on
 * Debian): it prints the `Inst`/`Conf` lines and the summary counts, nothing about bytes. So `-s` proves the plan and this call
 * answers the space; `--print-uris` changes nothing and downloads nothing.
 *
 * `C` is part of the environment, not an option: apt localizes `Need to get`, and a host whose locale the SSH session does not carry
 * would then print the line in another language and the parser would find no estimate at all. `LANG` and `LANGUAGE` too, because a
 * `LANGUAGE` set with `LC_ALL=C` still routes messages through gettext on some builds.
 */
export const estimateArgv = (list: string[]) => aptInstallArgv(list, "--print-uris");

/**
 * The two lock guards §11.9 asks for, together: apt waits for the dpkg lock up to its own timeout, and `flock` holds the same
 * lock's file for the whole call, so a concurrent unattended-upgrades run is waited out rather than raced. `flock -w 600` is the
 * same bound as the timeout: past it the run fails as a lock timeout, never hangs.
 */
export const LOCKED = ["flock", "-w", "600", "-x", "/var/lib/dpkg/lock-frontend"];

/**
 * The words a host runs for an install: `sudo -n` (never a prompt: a host without passwordless sudo fails as
 * no-passwordless-sudo, §4), `flock` on the dpkg lock (§11.9), then the one non-interactive environment apt is given (§11.2). The
 * core after them is `installArgv`'s; `sudo` precedes `flock` because the lock file is root's.
 */
export const installCommand = (list: string[], simulate = false) => ["sudo", "-n", ...LOCKED, "env", "DEBIAN_FRONTEND=noninteractive", ...installArgv(list, simulate)];

/**
 * The estimate (`--print-uris`) as a host runs it. It takes no lock: `apt-get --print-uris` reads no dpkg state and writes none, and
 * on a real host it answers while another run holds `/var/lib/dpkg/lock-frontend` (a simulation and the same list's install both
 * waited; this did not). So it must not queue behind `flock` — that would make planning wait out a patch already running, past the
 * kernel's 30 s plan deadline. The lock stays on the install and the simulation, which do take it.
 */
export const estimateCommand = (list: string[]) => ["sudo", "-n", "env", "LC_ALL=C", "LANG=C", "LANGUAGE=C", "DEBIAN_FRONTEND=noninteractive", ...estimateArgv(list)];

/** `apt-get update`, the same two lock guards as the install so a concurrent unattended-upgrades run is waited out (§11.9). */
export const UPDATE_ARGV = ["sudo", "-n", ...LOCKED, "apt-get", "update", "-o", "DPkg::Lock::Timeout=600"];

/** The read a run re-derives the plan from: what apt says it would upgrade now, after the refresh. */
export const SIMULATE_UPGRADE = ["apt-get", "-s", "upgrade", "-o", "DPkg::Lock::Timeout=600"];

/** A simulation's one line of change: what apt said it would do, to which package. */
export interface SimLine {
  action: "install" | "upgrade" | "downgrade" | "remove";
  name: string;
  version?: string;
}

/**
 * `apt-get -s install --only-upgrade …`. Two sources of truth, both read: the summary blocks (`The following NEW packages will be
 * installed:`, `… will be REMOVED:`, `… will be DOWNGRADED:`, `… will be upgraded:`) and the per-package `Inst`/`Remv`/`Purg`
 * lines. A package in the first three blocks, or an `Inst`/`Remv` outside the list, is a plan that is not what it claimed.
 */
export function parseSimulation(text: string): SimLine[] {
  const out: SimLine[] = [];
  // apt's headers put the adjective in different places (`The following NEW packages will be installed:`, `The following packages
  // will be REMOVED:`), so the verb decides and the noun is free.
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
    // A wrapped list line under a header: package names only, until a blank or a sentence.
    if (pending && /^[a-z0-9][a-z0-9+.:-]*(\s+[a-z0-9][a-z0-9+.:-]*)*$/.test(line.trim())) {
      for (const n of names(line)) out.push({ action: pending, name: n });
      continue;
    }
    pending = undefined;
    // `Inst name [old] (new suite [arch])` — the per-package line, and the only place the version is spelled.
    const inst = /^Inst (\S+) \[[^\]]*\] \((\S+)/.exec(line.trim());
    if (inst) { out.push({ action: "upgrade", name: inst[1]!, version: inst[2]!.replace(/,$/, "") }); continue; }
    const instNew = /^Inst (\S+) \((\S+)/.exec(line.trim());
    if (instNew) { out.push({ action: "install", name: instNew[1]!, version: instNew[2]!.replace(/,$/, "") }); continue; }
    const rem = /^(?:Remv|Purg) (\S+)/.exec(line.trim());
    if (rem) out.push({ action: "remove", name: rem[1]! });
  }
  return out;
}

/**
 * What the simulation says is outside the approved list (§11.1): any install, removal or downgrade at all, and any upgrade whose
 * package is not in the list or whose version is not the one the list names. Empty means the list is the whole change.
 */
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
 * `Need to get 12.3 MB of archives.` as bytes, or `null` when the text carries no estimate (§11.3: unavailable ≠ zero).
 *
 * When part of the list is already in apt's archive cache the line is `Need to get 0 B/2069 kB of archives.` — the bytes still to
 * fetch, then the whole archives' size. The space the run needs is the archives, cached or not: unpacking a cached package fills the
 * filesystem just the same, so this reads the total after the slash (the larger figure) and never the remaining-download half, which
 * would say 0 B for a fully cached 2 GB upgrade and pass a host with no room to unpack it.
 */
export function downloadEstimate(text: string): number | null {
  // apt groups thousands with a comma (`Need to get 900,000 kB of archives.`), so a comma is part of the number, not a break. Both
  // halves carry their own unit: `0 B/2069 kB`.
  const m = /Need to get ([0-9][0-9,.]*)\s*(B|kB|MB|GB)(?:\/([0-9][0-9,.]*)\s*(B|kB|MB|GB))? of archives\./i.exec(text);
  if (!m) return null;
  const toBytes = (n: string, unit: string) => {
    const v = Number(n.replace(/,/g, ""));
    return Number.isFinite(v) ? Math.round(v * ({ B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 } as Record<string, number>)[unit.toUpperCase()]!) : null;
  };
  // The total after the slash when apt prints one (`remaining/total`), else the only figure there is.
  return toBytes(m[3] ?? m[1]!, m[4] ?? m[2]!);
}

/** The space a run needs: the larger of 1 GB and twice the download estimate, in GB. */
export const neededGb = (downloadBytes: number) => Math.max(1, (downloadBytes / 1024 ** 3) * 2);

/**
 * §11.3, both mounts: free space on `/` and on `/boot` must each be at least `needed`. A mount the host did not answer (`/boot`
 * part of `/` on most cloud images) is not a refusal — there is no second filesystem to fill. Returns the numbers, so a refusal
 * reports them.
 */
export function diskVerdict(disk: { root_free_gb: number | null; boot_free_gb: number | null }, downloadBytes: number): { ok: true; needed: number } | { ok: false; needed: number; reason: string } {
  const needed = neededGb(downloadBytes);
  const low = (["root", "boot"] as const).filter((k) => { const v = disk[`${k}_free_gb`]; return v != null && v < needed; });
  if (!low.length) return { ok: true, needed };
  const said = low.map((k) => `${disk[`${k}_free_gb`]} GB free on ${k === "root" ? "/" : "/boot"}`).join(", ");
  return { ok: false, needed, reason: `not enough space: ${said}, and this run needs ${Math.round(needed * 100) / 100} GB (the larger of 1 GB and twice the ${Math.round((downloadBytes / 1024 ** 2) * 10) / 10} MB download)` };
}

/**
 * §11.6, the release guard: a `libc6` major.minor change or a `base-files` leading version change is a codename jump, not a patch,
 * so the run stops and reports rather than install it. `installed` is what the policy table says is installed now.
 */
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
