import { Cron } from "croner";
import { clockWords, type ClockFormat } from "../../sdk/src/cron-words.ts";
export { describeCron, type ClockFormat } from "../../sdk/src/cron-words.ts";
export { dayIn, ownerClock, startOfDay, validZone, zoneOr } from "./zone.ts";

// One reading of a schedule for every caller (the loader, settings and the scheduler): a schedule is a five-field cron line
// (or an alias such as @daily, so the minute stays the finest grain), its day fields matched as the board's matcher does
// (a day of the month AND a weekday, `domAndDow`), and its next slot in a zone. A one-off routine has no cron and no
// zone: it never slots. An owner who asks in words gets the cron line their agent writes.

// The slot of a schedule that never fires (a one-off, or a cron with no future run).
export const NEVER_RUNS = new Date(8.64e15);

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
const validCron = (cron: string): boolean => {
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

/** The first slot after `after`, or `NEVER_RUNS` for a one-off (no cron or zone). */
export function nextSlot(cron: string | null, tz: string | null, after: Date): Date {
  if (cron === null || tz === null) return NEVER_RUNS;
  return new Cron(cron, { timezone: tz, paused: true, domAndDow: true }).nextRun(after) ?? NEVER_RUNS;
}

/** A coming slot as its zone's clock says it: "Thu 09:00", with the date once it is a week or more away ("Thu 7 Jan 09:00"). */
export function slotWords(slot: Date, tz: string, now: Date, fmt: ClockFormat): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(slot).map((p) => [p.type, p.value]));
  const date = slot.getTime() - now.getTime() < 7 * 86_400_000 ? "" : ` ${parts.day} ${parts.month}`;
  return `${parts.weekday}${date} ${clockWords(Number(parts.hour), Number(parts.minute), fmt)}`;
}

// A fixed leap-year start, so "never fires" (a date no month has) doesn't depend on today.
const SCAN_FROM = new Date("2028-01-01T00:00:00Z");
const cronOf = (cron: string) => new Cron(cron, { timezone: "UTC", domAndDow: true, paused: true });

/** Why a manifest's schedule line can't run, or undefined when it can: not a cron line, or a date no month has. */
export function cronProblem(cron: string): string | undefined {
  if (!validCron(cron)) return `"${cron}" isn't a cron line (minute hour day month weekday), such as "0 9 * * 1-5"`;
  if (!cronOf(cron).nextRun(SCAN_FROM)) return `"${cron}" never fires: that month has no such day`;
  return undefined;
}

/** Whether two of the cron lines fire at the same moment: a routine files one task per line and slot, so that moment would run it twice.
 * The rarer line's next runs (its sample reaches further) are each matched against the other. */
export function coincide(crons: string[]): boolean {
  if (crons.length < 2) return false;
  const lines = crons.map(cronOf);
  const runs = lines.map((l) => l.nextRuns(500, SCAN_FROM));
  for (let i = 0; i < lines.length; i++)
    for (let k = i + 1; k < lines.length; k++) {
      const [rare, often] = (runs[i]!.at(-1)?.getTime() ?? Infinity) >= (runs[k]!.at(-1)?.getTime() ?? Infinity) ? [i, k] : [k, i];
      if (runs[rare]!.some((t) => lines[often]!.match(t))) return true;
    }
  return false;
}
