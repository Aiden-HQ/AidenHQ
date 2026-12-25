// A pending reboot's life: noted when a patch needs one (or a reboot found its window shut), offered once while the quiet window is
// open, and retired after 12 hours (kept until a check shows another reboot state or none). An "ask me first" machine's reboot is never offered: the owner asks for it.
import { inWindow } from "../service/src/clock.ts";
import type { Machine } from "../service/src/config.ts";

/** A pending reboot lasts 12 hours from when it was noted; after that it is reported once and no longer offered. */
export const PENDING_MS = 12 * 60 * 60 * 1000;

export interface PendingReboot {
  pending: string;
  noted_at: Date;
  offered: boolean;
}

export const expired = (p: PendingReboot, at: Date): boolean => at.getTime() - p.noted_at.getTime() > PENDING_MS;

/** The pending id to offer a reboot run for now, or none: only an unoffered, unexpired one, on a machine that reboots itself, while its window is open. */
export function rebootDue(m: Pick<Machine, "quiet_start" | "quiet_end" | "reboot_policy">, p: PendingReboot | undefined, at: Date, timeZone: string): string | undefined {
  if (!p || p.offered || expired(p, at) || m.reboot_policy === "ask") return undefined;
  return inWindow(m.quiet_start, m.quiet_end, at, timeZone) ? p.pending : undefined;
}
