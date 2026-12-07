import { Cron } from "croner";
import { validZone } from "../kinds/index.ts";

export { validZone };

// One reading of a schedule for every caller (the loader, settings and the scheduler): a five-field cron line (or an
// alias such as @daily, so the minute stays the finest grain), its day fields matched as the schedule parser writes them
// (a day of the month AND a weekday, `domAndDow`), and its next slot in a zone. A one-off routine has no cron and no
// zone: it never slots.

// The slot of a schedule that never fires (a one-off, or a cron with no future run).
export const NEVER = new Date(8.64e15);

const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
const NAMES: Record<string, number>[] = [{}, {}, {}, { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }, { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }];

/** Whether a cron field is lists, ranges, steps, `*`, and names in month and weekday, inside its range. */
function validField(field: string, i: number): boolean {
  const [lo, hi] = RANGES[i]!;
  return field.split(",").every((part) => {
    const [span, step, extra] = part.split("/");
    if (extra !== undefined || span === undefined || span === "") return false;
    if (step !== undefined && !(/^\d+$/.test(step) && Number(step) > 0)) return false;
    if (span === "*") return true;
    const val = (s: string) => (/^\d+$/.test(s) ? Number(s) : NAMES[i]![s.toLowerCase()]);
    const ends = span.split("-");
    if (ends.length > 2) return false;
    const a = val(ends[0]!);
    const b = ends.length === 2 ? val(ends[1]!) : a;
    return a !== undefined && b !== undefined && a >= lo && b <= hi && a <= b;
  });
}
export const validCron = (cron: string): boolean => {
  const f = cron.trim().split(/\s+/);
  const alias = f.length === 1 && f[0]!.startsWith("@");
  if (!alias && (f.length !== 5 || !f.every((x, i) => validField(x, i)))) return false;
  // What passes the field rules must also be a line the scheduler can run.
  try {
    new Cron(cron, { paused: true, domAndDow: true });
    return true;
  } catch {
    return false;
  }
};


/** The latest slot at or before `at` (computed directly, never by walking the missed ones), or undefined when there is none. */
export function lastSlot(cron: string, tz: string, at: Date): Date | undefined {
  return new Cron(cron, { timezone: tz, paused: true, domAndDow: true }).previousRuns(1, new Date(at.getTime() + 1))[0];
}

/** The first slot after `after`, or `NEVER` for a one-off (no cron or zone). */
export function nextSlot(cron: string | null, tz: string | null, after: Date): Date {
  if (cron === null || tz === null) return NEVER;
  return new Cron(cron, { timezone: tz, paused: true, domAndDow: true }).nextRun(after) ?? NEVER;
}
