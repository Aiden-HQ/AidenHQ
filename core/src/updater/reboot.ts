// The host reboots itself when it needs one and is idle (owner, 2026-12-09). A package that needs a reboot (a kernel, libc) leaves
// `/var/run/reboot-required`, the standard flag; its mtime says since when. The health loop's tick asks `step` once a minute:
//   - nothing to do unless the flag exists;
//   - never while an update or an apply holds the updater lock;
//   - only in the quiet window (03:00-05:00 in the owner's timezone, `WINDOW`), and only when the kernel reports nothing running
//     (`GET /v1/busy`: agent attempts that are not parked, live sandboxes);
//   - a reboot blocked for 24 h reboots at the next window anyway, after the kernel stops starting new work (`POST /v1/drain`, the
//     kernel's own `pause`, the one a SIGTERM drain makes) and gets up to `REBOOT_DRAIN_MS` to finish what runs. Steps still running resume
//     from the journal when their lease expires, as after any restart.
// It records a `host.reboot` event (the fleet's log; the owner is not told) and logs a line. After the reboot systemd brings the
// vault, Docker (every container has `restart: unless-stopped`, and none is stopped by hand here) and this updater back.
import { statSync } from "node:fs";
import type { StateStore } from "./state.ts";

const REBOOT_FLAG = "/var/run/reboot-required";
/** The quiet window: local hours, from inclusive to exclusive. */
export const WINDOW = { from: 3, to: 5 };
/** A reboot waiting this long behind running work stops waiting for it. */
export const BLOCKED_MS = 24 * 60 * 60_000;
/** How long the drained kernel gets to finish what runs before the host reboots anyway. */
export const REBOOT_DRAIN_MS = 2 * 60_000;

type RebootAction = "none" | "wait" | "drain" | "reboot";

/** The decision, with every input explicit. `busy` is undefined when the kernel cannot be read: unknown is never idle. `drainedFor` is null until a drain began. */
export function decideReboot(i: { needed: boolean; updating: boolean; inWindow: boolean; busy: number | undefined; neededFor: number; drainedFor: number | null }): RebootAction {
  if (!i.needed) return "none";
  if (i.updating) return "wait";
  if (i.drainedFor !== null) return i.busy === 0 || i.drainedFor >= REBOOT_DRAIN_MS ? "reboot" : "wait";
  if (!i.inWindow) return "wait";
  if (i.busy === 0) return "reboot";
  return i.neededFor >= BLOCKED_MS ? "drain" : "wait";
}

/** Whether `at` falls in the window on a clock set to `zone` (an unknown zone reads as UTC). */
export function inWindow(at: number, zone: string): boolean {
  let hour: number;
  try {
    hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(at));
  } catch {
    hour = new Date(at).getUTCHours();
  }
  return hour >= WINDOW.from && hour < WINDOW.to;
}

/** When the reboot flag was last written (ms since the epoch), or null when none is pending. */
export function flagSince(file = REBOOT_FLAG): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

export type RebootDeps = {
  store: StateStore;
  now(): number;
  zone(): string;
  /** Ms since the epoch the pending reboot was first needed; null when none is. */
  needed(): number | null;
  /** Agent attempts and sandboxes running now; undefined when the kernel did not answer. */
  busy(): Promise<number | undefined>;
  /** The kernel stops starting new work (its own pause); what runs goes on. */
  drain(): Promise<void>;
  /** Runs `fn` holding the updater lock; "busy" when an update or an apply holds it. */
  locked(fn: () => Promise<void>): Promise<"busy" | "ran">;
  reboot(): Promise<void>;
  /** A reboot that failed: the kernel stops being drained. */
  resume(): Promise<void>;
  log(msg: string): void;
};

export function createReboot(d: RebootDeps) {
  let drainStarted: number | null = null;
  return {
    async step(): Promise<RebootAction> {
      const since = d.needed();
      if (since === null) {
        drainStarted = null;
        return "none";
      }
      const t = d.now();
      let action: RebootAction = "wait";
      const outcome = await d.locked(async () => {
        const busy = await d.busy().catch(() => undefined);
        action = decideReboot({ needed: true, updating: false, inWindow: inWindow(t, d.zone()), busy, neededFor: t - since, drainedFor: drainStarted === null ? null : t - drainStarted });
        if (action === "drain") {
          d.log(`reboot needed for ${Math.round((t - since) / 3_600_000)} h behind running work: the kernel stops starting new work, then the host reboots`);
          drainStarted = t;
          await d.drain().catch((e: unknown) => d.log(`draining the kernel failed (${String(e)}); the host reboots after ${REBOOT_DRAIN_MS / 60_000} minutes anyway`));
        } else if (action === "reboot") {
          const text = `The host rebooted itself at ${new Date(t).toISOString()} to finish an update (${busy === 0 ? "idle" : `after ${Math.round((t - since) / 3_600_000)} h behind running work, drained first`}).`;
          await d.store.alert(`reboot:${Math.round(since)}`, text, "event");
          d.log(text);
          await d.reboot().catch(async (e: unknown) => {
            drainStarted = null;
            d.log(`the reboot failed (${String(e)}); the kernel works again`);
            await d.resume().catch(() => undefined);
          });
        }
      });
      return outcome === "busy" ? "wait" : action;
    },
  };
}
