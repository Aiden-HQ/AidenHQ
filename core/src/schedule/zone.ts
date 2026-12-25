import { dateIn, offsetMs } from "@aidenhq/core-sdk";
import { ianaZone } from "../../sdk/src/setting-checks.ts";

// The owner's day and time zone, in one place: every day boundary, "today" and local hour the kernel reads comes through here, on
// the SDK's one Intl reader, so the notice brake, the digest and the Board agree on which day it is.

/** Whether `tz` is an IANA zone name the runtime knows. */
export const validZone = ianaZone;

/** `tz` when it is a valid zone, else UTC (an unsaved or unknown setting reads as UTC). */
export const zoneOr = (tz: unknown): string => (typeof tz === "string" && validZone(tz) ? tz : "UTC");

/** The calendar date (YYYY-MM-DD) `at` falls on in `zone`. */
export const dayIn = (zone: string, at: Date | number): string => dateIn(typeof at === "number" ? at : at.getTime(), zone);

/** The owner's local date (YYYY-MM-DD) and hour at `at`. */
export function ownerClock(zone: string, at: Date): { date: string; hour: number } {
  const t = at.getTime();
  return { date: dateIn(t, zone), hour: new Date(t + offsetMs(t, zone)).getUTCHours() };
}

/** The UTC instant the day began in `zone`, at the zone's offset at that midnight (DST changes included). */
export function startOfDay(at: Date, zone: string): Date {
  const t = Math.floor(at.getTime() / 1000) * 1000;
  const midnight = Math.floor((t + offsetMs(t, zone)) / 86_400_000) * 86_400_000;
  const guess = midnight - offsetMs(t, zone);
  return new Date(midnight - offsetMs(guess, zone));
}
