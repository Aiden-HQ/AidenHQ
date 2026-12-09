// A reboot: need from the host's own flag, the quiet window in the owner's timezone (wraps midnight when it ends before it starts), a pending id over the boot ID,
// kernel and package set, and a come-back proof that is the boot ID changing, never SSH answering.
import { createHash } from "node:crypto";
import { inWindow } from "./clock.ts";
import { TIMEOUTS, type Connection } from "./ssh.ts";

interface RebootPackage { name: string; version: string }

/** The pending reboot id: a hash of the boot ID, running kernel, installed kernel awaiting boot and each reboot-triggering package with its installed version. Names alone would not do: a second update
 * to the same package leaves boot ID, `uname -r` and names unchanged, so an approval could ride it. Any change makes it a different reboot. */
export function pendingId(i: { boot_id: string; kernel: string; kernel_awaiting: string; reboot_pkgs: RebootPackage[] }): string {
  const pkgs = [...i.reboot_pkgs]
    .map((p) => `${p.name.trim()}=${p.version.trim()}`)
    .filter((p) => !p.startsWith("="))
    .sort()
    .join(",");
  return createHash("sha256").update([i.boot_id.trim(), i.kernel.trim(), i.kernel_awaiting.trim(), pkgs].join("\n")).digest("hex");
}

export interface RebootState { boot_id: string; kernel: string; kernel_awaiting: string; reboot_pkgs: RebootPackage[]; needed: boolean }

const REBOOT_READ = {
  bootId: ["cat", "/proc/sys/kernel/random/boot_id"],
  kernel: ["uname", "-r"],
  rebootPkgs: ["cat", "/var/run/reboot-required.pkgs"],
  rebootFlag: ["test", "-f", "/var/run/reboot-required"],
  installedVersions: ["dpkg-query", "-W"],
} as const;

/** The dpkg frontend lock, taken non-blocking and `--verbose` (which puts "failed to get lock" on stderr, telling a lock conflict from another failure): a package writer holding it means no state read or reboot while versions may change. */
const DPKG_LOCK_NOWAIT = ["sudo", "-n", "flock", "--verbose", "-n", "-x", "/var/lib/dpkg/lock-frontend"] as const;

/** Every lock on the host by path: apt and dpkg use fcntl locks that `flock(1)` neither takes nor sees on Linux, so a manual or unattended-upgrades transaction is found with `lslocks` (sudo resolves root's paths). */
const HELD_LOCKS = ["sudo", "-n", "lslocks", "-n", "-r", "-o", "PATH"] as const;

const aptBusy = (lslocks: string) => /^\/var\/lib\/(dpkg\/lock|apt\/lists\/lock)/m.test(lslocks);

export class RebootLocked extends Error {}

function parseInstalledVersions(text: string): Map<string, string> {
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
function awaitingKernel(running: string, installed: Map<string, string>): string {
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

/** The one reboot command: a fixed argv under the non-blocking dpkg lock, so a package writer still running makes it refuse instead of rebooting a different state. */
const REBOOT_ARGV = [...DPKG_LOCK_NOWAIT, "systemctl", "reboot"];

/** Rebooting: the window is rechecked at the moment of the reboot; the boot ID is polled every 5 s up to 900 s and only a changed boot ID is done, since a host that never went down still answers SSH. */
export async function rebootAndProve(c: Connection, i: { before: string; window: { start: string; end: string }; timeZone: string; at?: Date; clock?: { now: () => number; sleep: (ms: number) => Promise<void> } }): Promise<{ ok: true; boot_id_after: string } | { ok: false; reason: string; boot_id_after?: string }> {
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
    issued = e instanceof Error ? e : new Error(String(e));
  }
  const clock = i.clock ?? { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)) };
  const deadline = clock.now() + TIMEOUTS.reboot;
  let after = "";
  // The connection may drop while the host goes down: a failed read is expected, and the loop retries until the bound.
  while (clock.now() < deadline) {
    await clock.sleep(5_000);
    try { after = (await c.exec([...REBOOT_READ.bootId], TIMEOUTS.read)).stdout.trim(); } catch { continue; }
    if (after && after !== i.before) return { ok: true, boot_id_after: after };
  }
  return { ok: false, reason: `the boot ID did not change within ${Math.round(TIMEOUTS.reboot / 1000)} s (still ${after || i.before || "unknown"}): the reboot is not proven, so it is not done${issued ? ` (the reboot command answered: ${issued.message.slice(0, 200)})` : ""}`, ...(after ? { boot_id_after: after } : {}) };
}
