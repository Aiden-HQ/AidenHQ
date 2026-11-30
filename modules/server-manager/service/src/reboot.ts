// A reboot and the consent that binds it (spec §6, §10, §11.11-12): need from the host's own flag, the quiet window in the instance's timezone (wraps midnight when it ends before it starts), a pending id over the boot ID,
// kernel and package set, consent that expires 12 hours after it was granted, and a come-back proof that is the boot ID changing, never SSH answering.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TIMEOUTS, type Connection } from "./ssh.ts";

export const minutesOf = (hhmm: string) => {
  const m = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(hhmm);
  if (!m) throw new Error(`not a time: ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
};

/** Whether a moment is in `[start, end)` in the instance's zone, wrapping midnight when end <= start; `start === end` (a hand edit) is the full day, not never. */
export function inWindow(start: string, end: string, at: Date, timeZone: string): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  const now = hour * 60 + minute, from = minutesOf(start), to = minutesOf(end);
  return from === to ? true : from < to ? now >= from && now < to : now >= from || now < to;
}

export interface RebootPackage { name: string; version: string }

/** The pending reboot id (§6): a hash of the boot ID, running kernel, installed kernel awaiting boot and each reboot-triggering package with its installed version. Names alone would not do: a second update
 * to the same package leaves boot ID, `uname -r` and names unchanged, so an approval could ride it. Any change makes it a different reboot. */
export function pendingId(i: { boot_id: string; kernel: string; kernel_awaiting: string; reboot_pkgs: RebootPackage[] }): string {
  const pkgs = [...i.reboot_pkgs]
    .map((p) => `${p.name.trim()}=${p.version.trim()}`)
    .filter((p) => !p.startsWith("="))
    .sort()
    .join(",");
  return createHash("sha256").update([i.boot_id.trim(), i.kernel.trim(), i.kernel_awaiting.trim(), pkgs].join("\n")).digest("hex");
}

/** Consent lasts 12 hours from when it was granted (§6); after that the pending reboot is dropped and reported, never held. */
export const CONSENT_MS = 12 * 60 * 60 * 1000;

export interface Consent {
  pending: string;
  granted_at: string;
  filed?: string;
  /** The host key the decision was taken over: a re-pin after it is a different identity, so the consent no longer applies. */
  fingerprint?: string;
  /** When the kernel actually decided the record (the owner's approval on an ask-first machine), never when it was planned. */
  decided_at?: string;
}

/** Consent per machine in the data dir: the pending id a plan was raised for and when. Written from the plan (an unanswered card expires) and removed by the run that uses it, so a second approval of the same id is a fresh decision. */
export class ConsentStore {
  private readonly file: string;
  private map: Record<string, Consent>;
  constructor(dir: string) {
    this.file = join(dir, "reboot-consent.json");
    mkdirSync(dirname(this.file), { recursive: true });
    this.map = this.load();
  }
  /** The file as it is *now*: the executor, scheduler and plan each hold a store, and reading on every call is what makes one's expiry drop visible to the others and a re-filed approval start its own 12 hours. */
  private load(): Record<string, Consent> {
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8"));
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  }
  get(machine: string): Consent | undefined { return this.load()[machine]; }
  /** A consent for the *same* pending id keeps its original time (a record left open ages out); a different id or one past 12 hours starts fresh. */
  note(machine: string, pending: string, at = new Date()): Consent {
    this.map = this.load();
    const had = this.map[machine];
    if (had && had.pending === pending && at.getTime() - Date.parse(had.granted_at) <= CONSENT_MS) return had;
    this.map[machine] = { pending, granted_at: at.toISOString() };
    this.save();
    return this.map[machine]!;
  }
  /** The kernel's decision for a pending id, recorded when `execute` is called (after the kernel decided). Never written at plan time: an unanswered or rejected card, or a plan the kernel never runs, must authorise nothing
   * the scheduler could pick up. The same pending id and pin keeps its clock (a run deferred to a later window is the same decision). */
  decide(machine: string, pending: string, fingerprint: string, at = new Date(), prior?: Consent): Consent {
    this.map = this.load();
    const had = prior ?? this.map[machine];
    if (had && had.pending === pending && had.decided_at && at.getTime() - Date.parse(had.decided_at) <= CONSENT_MS) {
      this.map[machine] = { pending, granted_at: had.granted_at, decided_at: had.decided_at, fingerprint: had.fingerprint ?? fingerprint, ...(had.filed ? { filed: had.filed } : {}) };
      this.save();
      return this.map[machine]!;
    }
    this.map[machine] = { pending, granted_at: at.toISOString(), decided_at: at.toISOString(), fingerprint };
    this.save();
    return this.map[machine]!;
  }

  /** Re-arms a live decision's refile: a run that found its window closed leaves the decision standing, and clearing the "already filed" mark lets the scheduler file it once more when the window opens. The 12 hours are unchanged. */
  rearm(machine: string, pending: string): void {
    this.map = this.load();
    const c = this.map[machine];
    if (!c || c.pending !== pending || c.filed === undefined) return;
    const { filed: _filed, ...rest } = c;
    this.map[machine] = rest;
    this.save();
  }

  /** The decision a live consent rests on: same pending id and pinned host key, decided inside 12 hours, not yet spent. A deferred approved reboot is refiled for the next window without asking twice (§6). */
  decided(machine: string, pending: string, fingerprint: string, at = new Date()): Consent | undefined {
    this.map = this.load();
    const c = this.map[machine];
    if (!c || c.pending !== pending || !c.decided_at) return undefined;
    if (c.fingerprint && fingerprint && c.fingerprint !== fingerprint) return undefined;
    if (at.getTime() - Date.parse(c.decided_at) > CONSENT_MS) return undefined;
    return c;
  }
  markFiled(machine: string, pending: string): void {
    this.map = this.load();
    const c = this.map[machine];
    if (!c || c.pending !== pending || c.filed === pending) return;
    this.map[machine] = { ...c, filed: pending };
    this.save();
  }
  drop(machine: string): void {
    this.map = this.load();
    if (!(machine in this.map)) return;
    delete this.map[machine];
    this.save();
  }
  check(machine: string, pending: string, at = new Date(), fingerprint?: string): { ok: true; consent: Consent } | { ok: false; reason: string } {
    this.map = this.load();
    const c = this.map[machine];
    if (!c) return { ok: false, reason: "no consent is recorded for this reboot: it was dropped, or the record predates this run" };
    if (fingerprint && c.fingerprint && c.fingerprint !== fingerprint) return { ok: false, reason: "the host key was re-pinned after this consent was given: it authorises the machine it was decided for, not this one" };
    if (at.getTime() - Date.parse(c.decided_at ?? c.granted_at) > CONSENT_MS) return { ok: false, reason: `the consent expired (decided ${c.decided_at ?? c.granted_at}, more than 12 hours ago): the pending reboot is dropped and must be asked for again` };
    if (c.pending !== pending) return { ok: false, reason: "what the machine needs has changed since it was approved (a different boot ID, kernel or package set): this approval is for another reboot" };
    return { ok: true, consent: c };
  }
  private save(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.map, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

export interface RebootState { boot_id: string; kernel: string; kernel_awaiting: string; reboot_pkgs: RebootPackage[]; needed: boolean }

export const REBOOT_READ = {
  bootId: ["cat", "/proc/sys/kernel/random/boot_id"],
  kernel: ["uname", "-r"],
  rebootPkgs: ["cat", "/var/run/reboot-required.pkgs"],
  rebootFlag: ["test", "-f", "/var/run/reboot-required"],
  installedVersions: ["dpkg-query", "-W"],
} as const;

/** The dpkg frontend lock, taken non-blocking and `--verbose` (which puts "failed to get lock" on stderr, telling a lock conflict from another failure): a package writer holding it means no state read or reboot while versions may change. */
export const DPKG_LOCK_NOWAIT = ["sudo", "-n", "flock", "--verbose", "-n", "-x", "/var/lib/dpkg/lock-frontend"] as const;

/** Every lock on the host by path: apt and dpkg use fcntl locks that `flock(1)` neither takes nor sees on Linux, so a manual or unattended-upgrades transaction is found with `lslocks` (sudo resolves root's paths). */
export const HELD_LOCKS = ["sudo", "-n", "lslocks", "-n", "-r", "-o", "PATH"] as const;

export const aptBusy = (lslocks: string) => /^\/var\/lib\/(dpkg\/lock|apt\/lists\/lock)/m.test(lslocks);

export class RebootLocked extends Error {}

export function parseInstalledVersions(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const [name, version] = line.trim().split(/\s+/);
    if (!name || !version) continue;
    out.set(name, version);
    // `dpkg-query -W` prints a multi-arch package as `libc6:amd64` but reboot-required.pkgs names it `libc6`: keep both spellings.
    const base = name.replace(/:[a-z0-9-]+$/i, "");
    if (base !== name && !out.has(base)) out.set(base, version);
  }
  return out;
}

/** The installed kernel image(s) the next boot would load: concrete `linux-image-…` packages except the running one (meta packages are not a release), sorted. */
export function awaitingKernel(running: string, installed: Map<string, string>): string {
  const bare = (name: string) => name.replace(/:[a-z0-9-]+$/i, "");
  const runningPkgs = new Set([`linux-image-${running}`, `linux-image-unsigned-${running}`]);
  return [...installed.entries()]
    .filter(([name]) => /^linux-image-(?:unsigned-)?\d/.test(bare(name)) && !runningPkgs.has(bare(name)))
    .map(([name, version]) => `${bare(name)}=${version}`)
    .sort()
    .join(",");
}

/** The host's reboot state. `lock` marks the final read before a reboot: versions are read under the non-blocking dpkg lock, so a writer changing them makes this refuse rather than return a stale approval. */
export async function readRebootState(c: Connection, opts: { lock?: boolean } = {}): Promise<RebootState> {
  const flag = await c.probe([...REBOOT_READ.rebootFlag]);
  const pkgs = flag.code === 0 ? await c.probe([...REBOOT_READ.rebootPkgs]) : undefined;
  const boot = (await c.exec([...REBOOT_READ.bootId], TIMEOUTS.read)).stdout.trim();
  const kernel = (await c.exec([...REBOOT_READ.kernel], TIMEOUTS.read)).stdout.trim();
  if (opts.lock) {
    const held = await c.probe([...HELD_LOCKS], TIMEOUTS.read);
    if (held.code !== 0) throw new Error(`lslocks did not complete (exit ${held.code}${held.stderr.trim() ? `: ${held.stderr.trim().split("\n")[0]}` : ""}), so whether a package manager is running is unknown`);
    if (aptBusy(held.stdout)) throw new RebootLocked("a package manager was writing to the host, so the reboot state could not be read");
  }
  const installed = opts.lock
    ? await c.probe([...DPKG_LOCK_NOWAIT, ...REBOOT_READ.installedVersions], TIMEOUTS.read)
    : await c.exec([...REBOOT_READ.installedVersions], TIMEOUTS.read);
  if (opts.lock && installed.code !== 0) {
    if (/flock: failed to get lock/i.test(installed.stderr)) throw new RebootLocked("a package manager was writing to the host, so the reboot state could not be read");
    throw new Error(`dpkg-query -W did not complete (exit ${installed.code}${installed.stderr.trim() ? `: ${installed.stderr.trim().split("\n")[0]}` : ""})`);
  }
  const versions = parseInstalledVersions(installed.stdout);
  const reboot_pkgs = (pkgs?.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean).map((name) => ({ name, version: versions.get(name) ?? "" }));
  return { boot_id: boot, kernel, kernel_awaiting: awaitingKernel(kernel, versions), reboot_pkgs, needed: flag.code === 0 };
}

/** Whether a deferred reboot should be filed now (§6): a machine with a live consent (a patch needed a reboot not done inside the window) is filed once the window is open, unless that pending id was already filed
 * (a second file would be a second reboot for one approval). The 12 h expiry bounds it. */
export function rebootDue(i: { quiet_start: string; quiet_end: string }, consent: Consent | undefined, at: Date, timeZone: string): string | undefined {
  if (!consent) return undefined;
  if (consent.filed === consent.pending) return undefined;
  // A consent past 12 hours is dropped and reported, never filed: planning it would start a fresh clock for a consent found expired after the scheduler was offline.
  if (at.getTime() - Date.parse(consent.granted_at) > CONSENT_MS) return undefined;
  if (!inWindow(i.quiet_start, i.quiet_end, at, timeZone)) return undefined;
  return consent.pending;
}

/** The one reboot command: a fixed argv under the non-blocking dpkg lock, so a package writer still running makes it refuse instead of rebooting a different state. */
export const REBOOT_ARGV = [...DPKG_LOCK_NOWAIT, "systemctl", "reboot"];

/** Rebooting (§11.11-12): the window is rechecked at the moment of the reboot; the boot ID is polled every 5 s up to 900 s and only a changed boot ID is done, since a host that never went down still answers SSH. */
export async function rebootAndProve(c: Connection, i: { before: string; window: { start: string; end: string }; timeZone: string; at?: Date }): Promise<{ ok: true; boot_id_after: string } | { ok: false; reason: string; boot_id_after?: string }> {
  const at = i.at ?? new Date();
  if (!inWindow(i.window.start, i.window.end, at, i.timeZone)) return { ok: false, reason: `outside the quiet window ${i.window.start}–${i.window.end} (${i.timeZone}): the reboot waits for it` };
  // The host usually closes sshd before `systemctl reboot` returns, so a dropped connection is the reboot starting. Only a refused command (no `sudo`) is a failure, and the boot ID proof decides either way; a
  // failure here is kept and reported only if the boot ID never changes.
  let issued: Error | undefined;
  const busy = { ok: false as const, reason: "a package manager held the dpkg lock when the reboot was due, so the host was not rebooted: run again once it is clear" };
  // A writer that started after the final read (apt's fcntl lock, invisible to flock): refuse now. Outside the try, so a probe that can't answer fails before any reboot command is sent.
  const held = await c.probe([...HELD_LOCKS], TIMEOUTS.read);
  if (held.code !== 0) return { ok: false, reason: `lslocks did not complete (exit ${held.code}), so whether a package manager is running is unknown: nothing was rebooted` };
  if (aptBusy(held.stdout)) return busy;
  try {
    const r = await c.probe([...REBOOT_ARGV], TIMEOUTS.read);
    // A writer that took the lock after the final read: refuse now, rather than poll for a reboot that never happened.
    if (r.code !== 0 && /flock: failed to get lock/i.test(r.stderr)) return busy;
    // A dropped connection (ssh's 255) throws from `probe` into the catch below. A returned non-zero exit is the host refusing (sudo denied, systemctl failed): polling could credit an unrelated reboot, so fail now.
    if (r.code !== 0) return { ok: false, reason: `the reboot command was refused: exit ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim().split("\n")[0]}` : ""}; nothing was rebooted` };
  } catch (e) {
    issued = e as Error;
  }
  const deadline = Date.now() + TIMEOUTS.reboot;
  let after = "";
  // The connection may drop while the host goes down: a failed read is expected, and the loop retries until the bound.
  while (Date.now() < deadline) {
    await new Promise((ok) => setTimeout(ok, 5_000));
    try { after = (await c.exec([...REBOOT_READ.bootId], TIMEOUTS.read)).stdout.trim(); } catch { continue; }
    if (after && after !== i.before) return { ok: true, boot_id_after: after };
  }
  return { ok: false, reason: `the boot ID did not change within ${Math.round(TIMEOUTS.reboot / 1000)} s (still ${after || i.before || "unknown"}): the reboot is not proven, so it is not done${issued ? ` (the reboot command answered: ${issued.message.slice(0, 200)})` : ""}`, ...(after ? { boot_id_after: after } : {}) };
}
