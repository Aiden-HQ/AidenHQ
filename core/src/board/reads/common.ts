import { z } from "zod";

export const iso = (d: Date) => d.toISOString();
export const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
export const identifier = (n: number | bigint | string) => `T-${n}`;
export const Num = z.coerce.number();
export const Day = 86_400_000;

/** The owner's weekdays after `from` up to and including `to` (YYYY-MM-DD): how long a task has been carried over. */
export function workdaysBetween(from: string, to: string): number {
  let n = 0;
  for (let d = Date.parse(`${from}T00:00:00Z`) + Day; d <= Date.parse(`${to}T00:00:00Z`); d += Day) {
    const dow = new Date(d).getUTCDay();
    if (dow !== 0 && dow !== 6) n++;
  }
  return n;
}

/** Today's date in `tz` as YYYY-MM-DD. */
export function dayIn(tz: string, at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

export function validZone(tz: string | undefined): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
