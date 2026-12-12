// The host reboots itself when it needs one and is idle. A package that needs a reboot (a kernel, libc) leaves
// `/var/run/reboot-required`, the standard flag; its mtime says since when. A Debian or Ubuntu kernel install normally leaves no
// flag, so a running kernel older than the newest installed one is the other signal (`newerKernel`); the health loop's tick asks `step` once a minute:
//   - nothing to do unless a reboot is pending (the flag, or a kernel newer than the running one);
//   - never while an update, an apply or a package run (apt, the kernel-updates timer) is going;
//   - only in the quiet window (03:00-05:00 in the owner's timezone, `REBOOT_WINDOW`), and only when nothing runs: the kernel's
//     `GET /v1/busy` (agent attempts that are not parked, live sandboxes) and no CI runner holding a job;
//   - a reboot blocked for 24 h (`BLOCKED_MS`) reboots at the next window anyway, after the kernel stops starting new work
//     (`POST /v1/drain`, the kernel's own `pause`, the one a SIGTERM drain makes) and gets `REBOOT_DRAIN_MS` to finish what runs. Steps
//     still running resume from the journal when their lease expires, as after any restart; so does a step that a claim already in
//     flight starts at the moment of an idle reboot. A drain that the window's end or the flag's disappearance leaves behind is
//     undone by restarting the kernel.
// It records a `host.reboot` event for the fleet (the kernel files it from an updater alert whose id starts `reboot:`; the owner is not
// told) once the reboot is queued, and logs a line. After the reboot systemd brings the vault, Docker (every container has
// `restart: unless-stopped`, and none is stopped by hand here) and this updater back.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { type Hours, inHours } from "./decide.ts";
import type { StateStore } from "./state.ts";

const REBOOT_FLAG = "/var/run/reboot-required";
/** The quiet window: local hours, from inclusive to exclusive. */
const REBOOT_WINDOW: Hours = { from: 3, to: 5 };
/** A reboot waiting this long behind running work stops waiting for it. */
const BLOCKED_MS = 24 * 60 * 60_000;
/** How long the drained kernel gets to finish what runs before the host reboots anyway. */
const REBOOT_DRAIN_MS = 2 * 60_000;

type RebootAction = "none" | "wait" | "drain" | "reboot" | "abandon";

/** The decision, with every input explicit. `busy` is undefined when the kernel cannot be read: unknown is never idle. `drainedFor` is null until a drain began. */
function decideReboot(i: { needed: boolean; updating: boolean; inWindow: boolean; busy: number | undefined; neededFor: number; drainedFor: number | null }): RebootAction {
  if (!i.needed) return i.drainedFor === null ? "none" : "abandon";
  if (i.drainedFor !== null && !i.inWindow) return "abandon";
  if (i.updating) return "wait";
  if (i.drainedFor !== null) return i.busy === 0 || i.drainedFor >= REBOOT_DRAIN_MS ? "reboot" : "wait";
  if (!i.inWindow) return "wait";
  if (i.busy === 0) return "reboot";
  return i.neededFor >= BLOCKED_MS ? "drain" : "wait";
}

/** When the reboot flag was last written (ms since the epoch), or null when none is pending. */
export function flagSince(file = REBOOT_FLAG): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * The newest installed kernel that is newer than the running one, or null. Debian and Ubuntu install a kernel without writing
 * the reboot flag, so the running version is the only other signal. `compare` orders two versions as the distro does.
 */
function newerKernel(running: string, installed: { version: string; since: number }[], compare: (a: string, b: string) => number): { version: string; since: number } | null {
  let newest: { version: string; since: number } | null = null;
  for (const kernel of installed) {
    if (compare(kernel.version, running) <= 0) continue;
    if (newest === null || compare(kernel.version, newest.version) > 0) newest = kernel;
  }
  return newest;
}

/** Whether `lslocks` names a held dpkg lock. apt and dpkg take POSIX record locks, which a `flock` probe cannot see. */
export function packageLocked(lslocksOut: string): boolean {
  const paths = new Set(lslocksOut.split("\n").map((line) => line.trim().replace(/ \(deleted\)$/, "")).filter((line) => line !== "" && line !== "PATH"));
  return paths.has("/var/lib/dpkg/lock-frontend") || paths.has("/var/lib/dpkg/lock");
}

/** Whether a reboot was already queued for this running kernel and the newer image the bootloader did not pick. */
function kernelRebootTried(running: string, newest: string, record: string): boolean {
  return record.trim() === `${running} ${newest}`;
}

/** What the host says: the running kernel, the installed ones and dpkg's ordering of versions. */
function hostKernels(): { running: string; installed: { version: string; since: number }[]; compare: (a: string, b: string) => number } | null {
  let names: string[];
  try {
    names = readdirSync("/boot").filter((name) => name.startsWith("vmlinuz-"));
  } catch {
    return null;
  }
  const installed = names.map((name) => {
    const version = name.slice("vmlinuz-".length);
    let since = Date.now();
    try {
      since = statSync(`/var/lib/dpkg/info/linux-image-${version}.list`).mtimeMs;
    } catch {
      try {
        since = statSync(join("/boot", name)).mtimeMs;
      } catch {
        // Keep "now": the package's build time would make a just-installed kernel look a day old and force a drain.
      }
    }
    return { version, since };
  });
  // dpkg's own ordering, so kernel names compare as the distro compares them: the newest installed one wins.
  const compare = (a: string, b: string): number => {
    for (const [op, result] of [["gt", 1], ["eq", 0]] as const) {
      const r = spawnSync("dpkg", ["--compare-versions", a, op, b], { encoding: "utf8", timeout: 5_000 });
      if (r.status === 0) return result;
    }
    return -1;
  };
  return { running: release(), installed, compare };
}

/** A Debian or Ubuntu kernel install leaves no reboot flag: the newest installed kernel newer than the running one is the signal.
 *  `since` is when it was installed (null: none pending, or this pair was already rebooted for and did not take); `pending` the pair
 *  the last `since` found, which a reboot records in `tried`. */
export function installedKernel(d: { store: StateStore; tried: string; kernels?: typeof hostKernels }): { since(): number | null; pending(): { running: string; newest: string } | null } {
  let triedKernel: { running: string; newest: string } | null = null;
  const kernelTried = d.tried;
  const store = d.store;
  const since = (): number | null => {
    const k = (d.kernels ?? hostKernels)();
    if (k === null) return null;
    const { running, installed, compare } = k;
    const newer = newerKernel(running, installed, compare);
    triedKernel = newer === null ? null : { running, newest: newer.version };
    if (triedKernel !== null) {
      try {
        if (kernelRebootTried(triedKernel.running, triedKernel.newest, readFileSync(kernelTried, "utf8"))) {
          // Stop the nightly reboot without going silent: the fleet must hear that the fix is installed but not running.
          void store
            .alert(
              `reboot:kernel:${triedKernel.running}:${triedKernel.newest}`,
              `The host rebooted to apply kernel ${triedKernel.newest} but came back running ${triedKernel.running}: the bootloader still selects the older kernel, which may carry the security holes the update fixed. Select the new kernel (update-grub / GRUB_DEFAULT) and reboot, or install it again; the updater will not reboot for it again until the running or installed kernel changes.`,
            )
            .catch((e: unknown) => console.error(`updater: reporting the kernel that did not take failed: ${String(e)}`));
          return null;
        }
      } catch {
        // No record yet: this is the first reboot for this kernel pair.
      }
    }
    return newer?.since ?? null;
  };
  return { since, pending: () => triedKernel };
}

type RebootDeps = {
  store: StateStore;
  now(): number;
  zone(): string;
  /** Ms since the epoch the pending reboot was first needed; null when none is. */
  needed(): number | null;
  /** Agent attempts and sandboxes running now, plus CI runners holding a job; undefined when the kernel did not answer. */
  busy(): Promise<number | undefined>;
  /** A package run (apt, the kernel-updates timer) is going: its dpkg transaction is never cut off. */
  packages(): Promise<boolean>;
  /** Stops the timers that start a package transaction, so none begins under the reboot; a reboot starts them again. */
  stopPackageTimers(): Promise<void>;
  /** Starts the timers `stopPackageTimers` stopped when the reboot does not go ahead. */
  startPackageTimers(): Promise<void>;
  /** The kernel stops starting new work (its own pause); what runs goes on. */
  drain(): Promise<void>;
  /** The kernel works again (a restart: a pause lasts until the kernel restarts). */
  resume(): Promise<void>;
  /** The boot the updater runs on: a drain marker written under another boot is a reboot that happened, not a drain left behind. */
  boot(): string;
  /** When the drain began, kept across an updater restart; null when none is on. */
  mark: { read(): { at: number; boot: string } | null; write(at: number | null): void };
  /** Runs `fn` holding the updater lock; "busy" when an update or an apply holds it. */
  locked(fn: () => Promise<void>): Promise<"busy" | "ran">;
  /** Queues the reboot (systemctl returns before the host goes down). */
  reboot(): Promise<void>;
  /** Keeps the lock while the queued shutdown arrives: an update never starts under it. */
  hold(): Promise<void>;
  log(msg: string): void;
};

export function createReboot(d: RebootDeps) {
  return {
    async step(): Promise<string> {
      const mark = d.mark.read();
      // The host went down during the drain and came back up: its kernel was restarted by the boot, so the pause is gone with it.
      const rebooted = mark !== null && mark.boot !== "" && d.boot() !== "" && mark.boot !== d.boot();
      if (rebooted) {
        d.log("the host rebooted while the drain was on: the kernel is fresh and the marker goes");
        d.mark.write(null);
      }
      const since = d.needed();
      const drainStarted = rebooted ? null : mark?.at ?? null;
      if (since === null && drainStarted === null) return "none";
      const t = d.now();
      let action: RebootAction = "wait";
      const outcome = await d.locked(async () => {
        // Probe only in the quiet window: outside it the decision is "wait" (or "abandon" for a drain), so the once-a-minute
        // tick never runs a package check and a kernel busy read all day.
        const inQuiet = since !== null && inHours(d.now(), d.zone(), REBOOT_WINDOW);
        const updating = inQuiet ? await d.packages().catch(() => true) : false;
        const busy = inQuiet ? await d.busy().catch(() => undefined) : undefined;
        // The clock is read after the probes, which can take a while: a tick that began before 05:00 never reboots after it.
        const at = d.now();
        action = decideReboot({ needed: since !== null && d.needed() !== null, updating, inWindow: inHours(at, d.zone(), REBOOT_WINDOW), busy, neededFor: since === null ? 0 : at - since, drainedFor: drainStarted === null ? null : at - drainStarted });
        if (action === "abandon") {
          d.log("the reboot is no longer going ahead (the window closed or the flag is gone): the kernel works again");
          // The marker stays until the kernel is back, so a restart that fails is tried again on the next tick.
          await d.resume().then(() => d.mark.write(null), (e: unknown) => d.log(`restarting the kernel failed: ${String(e)}`));
        } else if (action === "drain") {
          d.log(`reboot needed for ${Math.round((t - (since ?? t)) / 3_600_000)} h behind running work: the kernel stops starting new work, then the host reboots`);
          d.mark.write(t);
          await d.drain().catch((e: unknown) => d.log(`draining the kernel failed (${String(e)}); the host reboots after ${REBOOT_DRAIN_MS / 60_000} minutes anyway`));
        } else if (action === "reboot") {
          // The idle probes take time (the kernel's busy route, docker top per runner): stop what could start a package run,
          // then check both once more, so a transaction or a job that began since the first check is waited for, never cut
          // off. The reboot re-arms the timers.
          await d.stopPackageTimers().catch((e: unknown) => d.log(`stopping the package timers failed: ${String(e)}`));
          if (await d.packages().catch(() => true)) {
            d.log("a package run started while the host was being checked: waiting for it");
            await d.startPackageTimers().catch((e: unknown) => d.log(`starting the package timers failed: ${String(e)}`));
            action = "wait";
            return;
          }
          // The window is checked once more right before the reboot, after those probes.
          const checkAt = d.now();
          if (!inHours(checkAt, d.zone(), REBOOT_WINDOW)) {
            d.log("the quiet window closed while the host was being checked: the reboot waits");
            await d.startPackageTimers().catch((e: unknown) => d.log(`starting the package timers failed: ${String(e)}`));
            if (drainStarted !== null) await d.resume().then(() => d.mark.write(null), (e: unknown) => d.log(`restarting the kernel failed: ${String(e)}`));
            action = drainStarted === null ? "wait" : "abandon";
            return;
          }
          // An idle reboot waits for work that started during the checks. A drained one at its deadline goes ahead instead:
          // the kernel starts nothing new under the drain, and steps that run resume from the journal after the boot.
          const forced = drainStarted !== null && checkAt - drainStarted >= REBOOT_DRAIN_MS;
          if (!forced && (await d.busy().catch(() => undefined)) !== 0) {
            d.log("work started while the host was being checked: waiting for it");
            await d.startPackageTimers().catch((e: unknown) => d.log(`starting the package timers failed: ${String(e)}`));
            action = "wait";
            return;
          }
          const text = `The host rebooted itself at ${new Date(t).toISOString()} to finish an update (${busy === 0 ? "idle" : "after 24 h behind running work, drained first"}).`;
          try {
            await d.reboot();
          } catch (e) {
            d.log(`the reboot failed (${String(e)}); the kernel works again`);
            if (drainStarted !== null) await d.resume().then(() => d.mark.write(null), () => undefined);
            await d.startPackageTimers().catch((err: unknown) => d.log(`starting the package timers failed: ${String(err)}`));
            action = "wait";
            return;
          }
          // Only a reboot that was queued is told (its id carries the flag's age, so one reboot is one event), and the lock is held
          // whether or not the telling works: an update never starts under a queued shutdown.
          try {
            d.log(text);
            await d.store.alert(`reboot:${Math.round(since ?? t)}`, text, "info");
          } catch (e) {
            d.log(`recording the reboot failed: ${String(e)}`);
          }
          await d.hold();
        }
      });
      return outcome === "busy" ? "wait" : action;
    },
  };
}
