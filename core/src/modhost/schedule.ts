// Schedules: the plain-English parser for a routine's `schedules` (the module loader turns them into cron rows with it).
// English or a five-field cron in, cron lines plus the schedule in words out; the time zone stays outside it. Next runs and
// gaps come from croner, with the scheduler's rule: a day of the month and a weekday must both match (the first Monday is
// days 1-7 on a Monday). Ported from kernel/sdk/src/schedule.ts, whose legacy copy stays until phase 9.
//
// The grammar has no "last day" and no every-other-week: those are refused with the reason, with two examples that work.

import { Cron } from "croner";

export const MIN_GAP_MINUTES = 15;
/** The time of day a day-only schedule ("every Monday") runs at when the owner names none, in minutes: 07:00. */
export const DEFAULT_TIME = 7 * 60;

export type Parsed = { crons: string[]; words: string; minGapMinutes: number };
export type Refusal = { error: string; examples: [string, string] };
type ClockFormat = "12h" | "24h";

const EXAMPLES: [string, string] = ["every weekday at 8am", "every 30 minutes on weekdays between 9:00 and 17:00"];
const refuse = (error: string, examples: [string, string] = EXAMPLES): Refusal => ({ error, examples });
export const isRefusal = (r: Parsed | Refusal): r is Refusal => "error" in r;
/** A refusal as one message that carries its examples (a tool error or a 400 is a string): "<why>. Try "<a>" or "<b>"." */
export const refusalText = (r: Refusal) => `${r.error.replace(/[.\s]+$/, "")}. Try "${r.examples[0]}" or "${r.examples[1]}".`;

// ------------------------------------------------------------------ words

const SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const PLURAL = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const NTH = ["first", "second", "third", "fourth"];
const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : NaN);

/** "8:45 AM" (12h) or "08:45" (24h): the board's clock words (services/board/src/clock.ts), so the one formatter's output matches. */
export function clockWords(hour: number, minute: number, fmt: ClockFormat = "12h"): string {
  const mm = String(minute).padStart(2, "0");
  return fmt === "24h" ? `${String(hour).padStart(2, "0")}:${mm}` : `${hour % 12 || 12}:${mm} ${hour < 12 ? "AM" : "PM"}`;
}

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10 > 3 ? 0 : n % 10]}`;
const andList = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

function days(dow: string): string | null {
  if (dow === "*") return "daily";
  if (dow === "1-5") return "weekdays";
  if (dow === "0,6" || dow === "6,0" || dow === "6-7" || dow === "6,7") return "weekends";
  const list = dow.split(",").map((d) => num(d) % 7);
  if (list.some(Number.isNaN)) return null;
  return list.length === 1 ? PLURAL[list[0]!]! : list.map((d) => SHORT[d]).join(", ");
}

/** The months field in words: "" for every month, "every 3 months" for an even step, else the month names. */
function monthsText(mon: string): string | null {
  if (mon === "*") return "";
  const list = mon.split(",").map(num);
  if (list.some((m) => Number.isNaN(m) || m < 1 || m > 12)) return null;
  const step = list.length > 1 ? list[1]! - list[0]! : 0;
  if (step > 1 && 12 % step === 0 && list.length === 12 / step && list.every((m, i) => m === list[0]! + i * step)) return `every ${step} months`;
  return list.map((m) => MONTHS[m - 1]).join(", ");
}

/** A cron line in plain words ("weekdays 8:45 AM", "every 4h", "every 30 min, 8:00 AM to 8:59 PM"); the cron itself when it's unusual. */
export function describeCron(cron: string, fmt: ClockFormat = "12h"): string {
  const clock = (h: number, m = 0) => clockWords(h, m, fmt);
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return cron;
  // as: the parser's own shape, copied unchanged from kernel/sdk/src/schedule.ts
  const [m, h, dom, mon, dow] = f as [string, string, string, string, string];
  const months = monthsText(mon);
  if (months === null) return cron;
  const on = days(dow);
  if (!on) return cron;
  const tail = `${on === "daily" ? "" : `, ${on}`}${months ? `, ${months}` : ""}`;
  let every;
  if ((every = /^\*\/(\d+)$/.exec(m)) && dom === "*") {
    const range = /^(\d+)-(\d+)$/.exec(h);
    if (h === "*") return `every ${every[1]} min${tail}`;
    if (range) return `every ${every[1]} min, ${clock(Number(range[1]))} to ${clock(Number(range[2]), 59)}${tail}`;
    return cron;
  }
  if (!/^\d+$/.test(m)) return cron;
  if ((every = /^\*\/(\d+)$/.exec(h)) && dom === "*") return `${every[1] === "1" ? "hourly" : `every ${every[1]}h`}${tail}`;
  if (h === "*" && dom === "*") return `hourly${tail}`;
  const hours = h.split(",").map(num);
  if (hours.some(Number.isNaN)) return cron;
  const times = hours.map((x) => clock(x, Number(m))).join(" and ");
  if (dom !== "*") {
    const d = num(dom);
    const week = /^(\d+)-(\d+)$/.exec(dom);
    const mdays = months ? `${months}, ` : "";
    // Days 1-7 on a Monday is the first Monday: the board's old "monthly_weekday" rows are crons like this.
    if (week && dow !== "*" && !on.includes(",") && Number(week[2]) - Number(week[1]) === 6 && (Number(week[1]) - 1) % 7 === 0) {
      const wd = LONG[num(dow) % 7];
      return wd ? `${mdays || "monthly, "}the ${NTH[(Number(week[1]) - 1) / 7]} ${wd}, ${times}` : cron;
    }
    if (Number.isNaN(d) || dow !== "*") return cron;
    return `${months ? `${months}, ` : "monthly "}on the ${ordinal(d)}, ${times}`;
  }
  return `${on}${months ? `, ${months}` : ""} ${times}`;
}


// ------------------------------------------------------------------ cron lines

// The five-field pre-check: croner takes more syntax (seconds, `L`, `#`, `?`) than a routine's cron line may use.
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
const validCron = (cron: string) => {
  const f = cron.trim().split(/\s+/);
  return f.length === 5 && f.every((x, i) => validField(x, i));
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

function measured(crons: string[], words: string): Parsed | Refusal {
  const minGapMinutes = minGapOf(crons);
  if (minGapMinutes === null) return refuse("that isn't a schedule a cron line can say");
  if (minGapMinutes < MIN_GAP_MINUTES)
    return refuse(`it would run every ${minGapMinutes} minutes at times; a schedule runs at most every ${MIN_GAP_MINUTES} minutes (counting past midnight)`, ["every 15 minutes", "every 30 minutes on weekdays between 9:00 and 17:00"]);
  return { crons, words, minGapMinutes };
}

// ------------------------------------------------------------------ English

const DAY = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)s?";
const TIME = "(?:noon|midnight|\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)?)";
const NTH_WORD = "(?:first|second|third|fourth|1st|2nd|3rd|4th)";
// as: the parser's own shape, copied unchanged from kernel/sdk/src/schedule.ts
const dayIndex = (s: string) => ({ sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 })[s.slice(0, 3) as "sun"] as number;
// as: the parser's own shape, copied unchanged from kernel/sdk/src/schedule.ts
const nthIndex = (s: string) => ({ first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4 })[s] as number;

/** "8am", "17:00", "5:30 pm", "noon" as minutes of the day; null when it isn't a time. */
function clockOf(s: string): number | null {
  const t = s.trim().toLowerCase().replace(/\./g, "").replace(/\s+/g, "");
  if (t === "noon") return 720;
  if (t === "midnight") return 0;
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(t);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (min > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3] === "pm" ? 12 : 0);
  } else if (h > 23) return null;
  return h * 60 + min;
}

/** Values as a compressed cron field: a number, `*`, a list, `a-b`, and (minutes and hours only) a stepped range or "every s". */
function field(values: number[], max: number, steps = true): string {
  const v = [...new Set(values)].sort((a, b) => a - b);
  if (v.length === max) return "*";
  const step = v.length > 1 ? v[1]! - v[0]! : 0;
  if (v.length > 1 && v.every((x, i) => x === v[0]! + i * step)) {
    if (steps && v[0] === 0 && max % step === 0 && v.length === max / step) return `*/${step}`;
    if (v.length > 2 && step === 1) return `${v[0]}-${v.at(-1)}`;
    if (steps && v.length > 2) return `${v[0]}-${v.at(-1)}/${step}`;
  }
  const parts: string[] = [];
  for (let i = 0; i < v.length; ) {
    let j = i;
    while (v[j + 1] === v[j]! + 1) j++;
    if (j - i >= 2) parts.push(`${v[i]}-${v[j]}`);
    else for (let k = i; k <= j; k++) parts.push(String(v[k]));
    i = j + 1;
  }
  return parts.join(",");
}

/** Times of day as cron lines: hours sharing the same minutes share a line (5:30 and 6:00..17:30 on the half hours is two lines). */
function cronLines(times: number[], tail: string): string[] {
  const byHour = new Map<number, number[]>();
  for (const t of times) byHour.set(Math.floor(t / 60), [...(byHour.get(Math.floor(t / 60)) ?? []), t % 60]);
  const groups = new Map<string, { hours: number[]; minutes: number[] }>();
  for (const [h, mins] of [...byHour].sort((a, b) => a[0] - b[0])) {
    const key = mins.join(",");
    const g = groups.get(key) ?? { hours: [], minutes: mins };
    g.hours.push(h);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => `${field(g.minutes, 60)} ${field(g.hours, 24)} ${tail}`);
}

const dowField = (list: number[]) => field(list, 7, false);
function daysLabel(dow: string): string {
  if (dow === "*") return "Every day";
  if (dow === "1-5") return "Mon–Fri";
  if (dow === "0,6") return "Sat and Sun";
  const list = dow.split(",").flatMap((p) => (/^\d-\d$/.test(p) ? Array.from({ length: Number(p[2]) - Number(p[0]) + 1 }, (_, i) => Number(p[0]) + i) : [Number(p)]));
  return list.length === 1 ? `Every ${LONG[list[0]!]}` : andList(list.map((d) => SHORT[d]!));
}
/** The days as the parser reads them back: "weekdays", "weekends", or the weekday names it accepts. */

/**
 * Turn English (or a five-field cron) into cron lines. `fmt` is the owner's clock format for the words. A phrase the grammar can't say
 * exactly is refused with the reason and two examples that work.
 */
export function parseSchedule(text: string, fmt: ClockFormat = "12h", opts: { defaultTime?: number } = {}): Parsed | Refusal {
  const raw = text.trim().replace(/[.,;!?\s]+$/, "");
  if (!raw) return refuse("say when it should run");
  const clock = (t: number) => clockWords(Math.floor(t / 60), t % 60, fmt);
  const fields = raw.split(/\s+/);
  if (fields.length === 5 && /^[\d*,/-]+$/.test(fields[0]!) && /^[\d*,/-]+$/.test(fields[1]!) && fields.every((f) => /^[\w*,/-]+$/.test(f))) {
    const cron = fields.join(" ");
    if (!validCron(cron)) return refuse(`"${raw}" isn't a valid cron line (minute hour day month weekday)`);
    if (!cronOf(cron).nextRun(SCAN_FROM)) return refuse(`"${raw}" never fires: that month has no such day`);
    return measured([cron], describeCron(cron, fmt));
  }

  let s = ` ${raw.toLowerCase().replace(/\s+/g, " ").replace(/[–—]/g, "-")} `;
  // A match is blanked to spaces of its own length, so the places of the days and the times stay comparable.
  const take = (re: RegExp): RegExpExecArray | null => {
    const m = re.exec(s);
    if (m) s = `${s.slice(0, m.index)}${" ".repeat(m[0].length)}${s.slice(m.index + m[0].length)}`;
    return m;
  };
  const dayAt: number[] = [];
  const timeAt: number[] = [];

  if (/\b(?:other|alternate|alternating|fortnight\w*|bi-?weekly|bi-?monthly|fortnightly)\b/.test(s)) return refuse("alternate days and weeks can't be said exactly in a schedule; pick every day, a weekday list, or a day of the month");
  if (/\bor\b/.test(s)) return refuse("'or' can't be said exactly in a schedule (it would run at both); give each time its own schedule, or list them with 'and'", ["every weekday at 8am and 9am", "every Monday and Thursday at 9:00"]);
  if (/\blast\b/.test(s)) return refuse("the last day or weekday of a month can't be said exactly (months differ in length); pick the 1st to the 28th, or the first to fourth weekday");
  if (/\bevery\s+\d+\s*(?:days?|weeks?|months?|years?)\b/.test(s)) return refuse("a schedule repeats on days of the week or month, or every few minutes or hours; every N days, weeks or months can't be said exactly");

  // A window the repeats stay inside: "between 5:30 and 18:00" (the end is excluded).
  const win = take(new RegExp(`\\b(?:between|from)\\s+(${TIME})\\s+(?:and|to|-)\\s+(${TIME})\\b`));
  let window: [number, number] | null = null;
  if (win) {
    const [a, b] = [clockOf(win[1]!), clockOf(win[2]!)];
    if (a === null || b === null) return refuse("the times in that window aren't times of day");
    if (b <= a) return refuse("a window can't cross midnight; use one that ends the same day");
    window = [a, b];
  }

  // Monthly: "the first Monday of every month", "every month on the 1st".
  let dom: string | null = null;
  let monthlyDow: string | null = null;
  const nth = take(new RegExp(`\\b(?:on\\s+)?the\\s+(${NTH_WORD})\\s+(${DAY.replace(/s\?$/, "")})\\s+of\\s+(?:every|each|the)\\s+month\\b`)) ?? take(new RegExp(`\\b(?:(?:every|each)\\s+month|monthly)\\s+on\\s+the\\s+(${NTH_WORD})\\s+(${DAY.replace(/s\?$/, "")})\\b`));
  if (nth) {
    const n = nthIndex(nth[1]!);
    dom = `${(n - 1) * 7 + 1}-${n * 7}`;
    monthlyDow = String(dayIndex(nth[2]!));
  }
  const dayNo = take(/\b(?:(?:every|each)\s+month|monthly)\s+on\s+the\s+(\d{1,2})(?:st|nd|rd|th)?\b/) ?? take(/\bthe\s+(\d{1,2})(?:st|nd|rd|th)?\s+of\s+(?:every|each|the)\s+month\b/);
  if (dayNo) {
    const d = Number(dayNo[1]);
    if (d < 1 || d > 28) return refuse(`day ${d} would skip short months; pick a day from the 1st to the 28th`);
    // A weekday rule already set is "the first Monday"; a date is a different rule. One cron line holds one day-of-month, so the date
    // would overwrite the range and keep the weekday filter ("0 9 20 * 1": only a 20th that is a Monday). Ask for two schedules.
    if (monthlyDow !== null) return refuse("one schedule has one monthly rule; give the weekday and the date their own schedules ('the first Monday of every month at 9', then 'every month on the 20th at 9')", ["the first Monday of every month at 9", "every month on the 20th at 9"]);
    dom = String(d);
  }

  // Repeats: "every 30 minutes", "every 2 hours", "every hour", "hourly".
  let every: { unit: "min" | "hour"; n: number } | null = null;
  const rep = take(/\bevery\s+(\d+)\s*(minutes?|mins?|hours?|hrs?|h)\b/);
  if (rep) every = { unit: rep[2]!.startsWith("m") ? "min" : "hour", n: Number(rep[1]) };
  else if (take(/\bevery\s+minute\b/)) every = { unit: "min", n: 1 };
  else if (take(/\b(?:every\s+hour|hourly)\b/)) every = { unit: "hour", n: 1 };

  // Days: "every weekday", "Mondays and Thursdays", "Mon-Fri", "daily".
  let dow: number[] | null = null;
  let named: RegExpExecArray | null;
  if ((named = take(/\bweekdays?\b/))) (dow = [1, 2, 3, 4, 5]), dayAt.push(named.index);
  else if ((named = take(/\bweekends?\b/))) (dow = [0, 6]), dayAt.push(named.index);
  else if ((named = take(/\b(?:every\s?day|each\s+day|daily)\b/))) (dow = [0, 1, 2, 3, 4, 5, 6]), dayAt.push(named.index);
  else {
    const range = take(new RegExp(`\\b(${DAY})\\s*(?:to|through|-)\\s*(${DAY})\\b`));
    if (range) {
      dayAt.push(range.index);
      const [a, b] = [dayIndex(range[1]!), dayIndex(range[2]!)];
      dow = a <= b ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : null;
      if (!dow) return refuse(`${range[1]} to ${range[2]} wraps past the end of the week; list the days instead`);
    }
    for (let m; (m = take(new RegExp(`\\b(${DAY})\\b`))); ) (dow = [...(dow ?? []), dayIndex(m[1]!)]), dayAt.push(m.index);
  }
  if (dow) dow = [...new Set(dow)].sort((x, y) => x - y);
  const weekly = take(/\bweekly\b/);
  const monthly = take(/\b(?:(?:every|each)\s+month|monthly)\b/);

  // Times of day: "at 8am", "at 5:30, 12:00 and 16:00".
  const at: number[] = [];
  for (let m; (m = take(new RegExp(`\\b${TIME}(?=[\\s,;]|$)`))); ) {
    const t = clockOf(m[0]);
    if (t === null) return refuse(`"${m[0].trim()}" isn't a time of day`);
    at.push(t);
    timeAt.push(m.index);
  }
  // A day given without a time takes the caller's default (the tasks tools promise 07:00 when the owner names none).
  if (!at.length && !every && !window && (dom !== null || dow !== null) && opts.defaultTime !== undefined) at.push(opts.defaultTime);
  // Days on both sides of a time ("every Monday at 8 and every Friday at 9"): one schedule has one set of days, so it would run each time on each day.
  if (dayAt.some((d) => timeAt.some((t) => t < d)) && dayAt.some((d) => timeAt.some((t) => t > d))) return refuse("one schedule has one set of days and times; give each its own schedule ('every Monday at 8', then 'every Friday at 9')");

  const left = s.replace(/\b(?:every|each|on|at|the|of|and|from|to|then|a|day|days|month|monthly|weekly|daily)\b/g, " ").replace(/[,;&-]/g, " ").replace(/\s+/g, " ").trim();
  if (left) return refuse(`I didn't understand "${left}"`);

  if (dom !== null && (dow || every || window)) return refuse("a day of the month takes a time of day only: 'every month on the 1st at 9:00'");
  // "monthly at 9am" or "weekly at 9am" would silently become every day: ask for the day it means.
  if (monthly && dom === null) return refuse("a monthly schedule needs the day it runs ('every month on the 1st at 9:00', or 'the first Monday of every month at 9')", ["every month on the 1st at 9:00", "the first Monday of every month at 9"]);
  if (weekly && !dow) return refuse("a weekly schedule needs the weekday it runs ('every Monday at 9:00', or 'every Monday and Thursday at 7:30pm')", ["every Monday at 9:00", "every Monday and Thursday at 7:30pm"]);
  if (every) {
    if (at.length) return refuse("pick either a repeat ('every 2 hours') or times of day ('at 8:00 and 16:00'), not both");
    const stepMinutes = every.unit === "min" ? every.n : every.n * 60;
    if (every.unit === "min" && every.n < MIN_GAP_MINUTES) return refuse(`a schedule runs at most every ${MIN_GAP_MINUTES} minutes, not every ${every.n}`, ["every 15 minutes", "every 30 minutes on weekdays between 9:00 and 17:00"]);
    if (every.unit === "min" && 60 % every.n !== 0) return refuse(`every ${every.n} minutes doesn't divide the hour evenly; use 15, 20, 30 or 60`, ["every 30 minutes", "every 2 hours"]);
    if (every.unit === "hour" && 24 % every.n !== 0) return refuse(`every ${every.n} hours doesn't divide the day evenly; use 1, 2, 3, 4, 6, 8, 12 or 24`, ["every 2 hours", "every 4 hours on weekdays"]);
    const [start, end] = window ?? [0, 1440];
    const times: number[] = [];
    for (let t = start; t < end; t += stepMinutes) times.push(t);
    const list = dow ?? [0, 1, 2, 3, 4, 5, 6];
    const df = list.length === 7 ? "*" : dowField(list);
    const crons = cronLines(times, `* * ${df}`);
    const lead = every.unit === "min" ? `Every ${every.n} min` : every.n === 1 ? "Every hour" : `Every ${every.n} hours`;
    const where = [df === "*" ? "" : daysLabel(df), window ? `${clock(window[0])} to ${clock(window[1])}` : ""].filter(Boolean);
    return measured(crons, [lead, ...where].join(", "));
  }
  if (window) return refuse("a window ('between 9:00 and 17:00') goes with a repeat: 'every 30 minutes between 9:00 and 17:00'");
  if (!at.length) return refuse(dom !== null || dow ? "say a time of day: 'at 9:00'" : "I couldn't find when it should run");
  const times = [...new Set(at)].sort((a, b) => a - b);
  const when = `at ${andList(times.map(clock))}`;
  if (dom !== null) {
    const tail = monthlyDow !== null ? `${dom} * ${monthlyDow}` : `${dom} * *`;
    const words = monthlyDow !== null ? `${cap(NTH[Number(dom.split("-")[0]) / 7 | 0]!)} ${LONG[Number(monthlyDow)]} of each month ${when}` : `Monthly on the ${ordinal(Number(dom))} ${when}`;
    return measured(cronLines(times, tail), words);
  }
  const list = dow ?? [0, 1, 2, 3, 4, 5, 6];
  const df = list.length === 7 ? "*" : dowField([...new Set(list)]);
  return measured(cronLines(times, `* * ${df}`), `${daysLabel(df)} ${when}`);
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
