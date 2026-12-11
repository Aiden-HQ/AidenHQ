import { dateIn, renderInZone } from "@aidenhq/core-sdk";

/** The calendar date and the HH:MM an instant shows on `tz`'s wall clock. */
export function localParts(epochMs: number, tz: string): { date: string; time: string } {
  const wall = renderInZone(new Date(epochMs).toISOString(), tz);
  return { date: dateIn(epochMs, tz), time: wall.slice(11, 16) };
}

export const toIso = (epochMs: number): string => new Date(epochMs).toISOString();

export const MINUTE = 60_000;
