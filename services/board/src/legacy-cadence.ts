// The cadence kinds the board's repeats had before schedules were plain English (weekly, monthly_day, monthly_weekday), kept only to read
// the rows stored by then: each becomes the cron it always made (the store's migration, and the one-time conversion of the board's own
// scheduler's rows in recurring.ts). Nothing writes a cadence any more.
import { WEEKDAYS } from "./dates.js";

export type Cadence =
  | { kind: "weekly"; weekday: (typeof WEEKDAYS)[number]; interval: number }
  | { kind: "monthly_day"; day: number | "last"; interval: number }
  | { kind: "monthly_weekday"; nth: number | "last"; weekday: (typeof WEEKDAYS)[number]; interval: number };

/** Months a rule runs in: every `interval` months from the anchor month (1-12). */
function months(interval: number, anchor: number): string {
  if (interval === 1) return "*";
  if (12 % interval !== 0) throw new Error(`every ${interval} months can't be a schedule`);
  return Array.from({ length: 12 }, (_, i) => i + 1).filter((m) => (((m - anchor) % interval) + interval) % interval === 0).join(",");
}

/** The cron a stored cadence at a local time (HH:MM) made; throws for one cron can't say. */
export function legacyCron(c: Cadence, time: string, anchor: number): string {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const at = `${m} ${h}`;
  const dow = (w: (typeof WEEKDAYS)[number]) => (WEEKDAYS.indexOf(w) + 1) % 7; // cron's Sunday is 0
  if (c.kind === "weekly") {
    if (c.interval !== 1) throw new Error("every other week can't be a schedule");
    return `${at} * * ${dow(c.weekday)}`;
  }
  if (c.kind === "monthly_day") {
    if (c.day === "last" || c.day > 28) throw new Error("the last day of the month, and days 29-31, can't be a schedule");
    return `${at} ${c.day} ${months(c.interval, anchor)} *`;
  }
  if (c.nth === "last") throw new Error("the last weekday of the month can't be a schedule");
  return `${at} ${(c.nth - 1) * 7 + 1}-${c.nth * 7} ${months(c.interval, anchor)} ${dow(c.weekday)}`;
}
