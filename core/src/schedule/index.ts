import { Cron } from "croner";

// One reading of a schedule for every caller (the loader, settings and the scheduler): a strict five-field cron line,
// its day fields matched as the schedule parser writes them (a day of the month AND a weekday, `domAndDow`), a
// 15-minute floor between runs, and its next slot in a zone. A one-off routine has no cron and no zone: it never slots.

export const MIN_GAP_MINUTES = 15;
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
  if (f.length !== 5 || !f.every((x, i) => validField(x, i))) return false;
  // What passes the field rules must also be a line the scheduler can run.
  try {
    new Cron(cron, { paused: true, domAndDow: true });
    return true;
  } catch {
    return false;
  }
};

// Gaps are read in UTC from a fixed leap-year start, so they don't depend on today, over each line's next runs: thousands
// reach month ends and midnights, where an irregular pattern bunches up. Between two lines, the rarer one's runs (its
// sample reaches further) are each checked against the other's nearest runs, so a frequent line meets a yearly one.
const SCAN_FROM = new Date("2028-01-01T00:00:00Z");
const SCAN_RUNS = 3000;
const DAY_MS = 86_400_000;
const cronOf = (cron: string) => new Cron(cron, { timezone: "UTC", domAndDow: true, paused: true });

/** The smallest gap, in minutes, between upcoming runs of a set of cron lines: 0 when two lines fire at the same moment (null when one isn't a valid cron line or none ever fires). */
export function minGapOf(crons: string[]): number | null {
  if (!crons.length || !crons.every(validCron)) return null;
  const lines = crons.map(cronOf);
  const runs = lines.map((l) => l.nextRuns(SCAN_RUNS, SCAN_FROM).map((d) => d.getTime()));
  if (runs.every((r) => !r.length)) return null;
  let gap = DAY_MS;
  for (const r of runs) for (let i = 1; i < r.length; i++) gap = Math.min(gap, r[i]! - r[i - 1]!);
  for (let i = 0; i < lines.length; i++)
    for (let k = i + 1; k < lines.length; k++) {
      const [rare, often] = (runs[i]!.at(-1) ?? Infinity) >= (runs[k]!.at(-1) ?? Infinity) ? [i, k] : [k, i];
      for (const t of runs[rare]!) {
        // The other line's first run after (t - gap) is within the gap of t when the two come closer than any pair so far.
        for (let n = lines[often]!.nextRun(new Date(t - gap)); n && Math.abs(n.getTime() - t) < gap; n = lines[often]!.nextRun(new Date(t - gap)))
          gap = Math.abs(n.getTime() - t);
        if (gap === 0) return 0;
      }
    }
  return gap / 60_000;
}


/** Whether `tz` is a named IANA zone (Asia/Dubai, UTC), never a numeric offset: Postgres reads offsets with the opposite sign to Intl. */
export function validZone(tz: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The first slot after `after`, or `NEVER` for a one-off (no cron or zone). */
export function nextSlot(cron: string | null, tz: string | null, after: Date): Date {
  if (cron === null || tz === null) return NEVER;
  return new Cron(cron, { timezone: tz, paused: true, domAndDow: true }).nextRun(after) ?? NEVER;
}
