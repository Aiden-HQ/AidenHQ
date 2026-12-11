import { Cron } from "croner";
import { cronProblem } from "../schedule/index.ts";

const validCron = (cron: string) => cronProblem(cron) === undefined;

// Legacy's plain-English schedules as the exact cron lines its parser produced (the legacy branch's kernel/sdk/src/schedule.ts, ported to
// core/src/modhost/schedule.ts until the core took cron only). Checkpoint code: the porter is its one caller, so a local module's
// "every 30 minutes" keeps running when it moves to the new core. A phrase it can't say is the porter's step for a person.

type Converted = { crons: string[] } | { error: string };

const SCAN_FROM = new Date("2028-01-01T00:00:00Z");
const cronOf = (cron: string) => new Cron(cron, { timezone: "UTC", domAndDow: true, paused: true });
const refuse = (error: string): Converted => ({ error });
const checked = (crons: string[]): Converted => (!crons.length || !crons.every(validCron) ? refuse("that isn't a schedule a cron line can say") : { crons });

const DAY = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)s?";
const TIME = "(?:noon|midnight|\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)?)";
const NTH_WORD = "(?:first|second|third|fourth|1st|2nd|3rd|4th)";
// as: the parser's own shape, copied unchanged from the legacy parser
const dayIndex = (s: string) => ({ sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 })[s.slice(0, 3) as "sun"] as number;
// as: the parser's own shape, copied unchanged from the legacy parser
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

/** A legacy schedule (English, or a five-field cron) as the cron lines legacy ran, or why it can't be said. */
export function scheduleCrons(text: string): Converted {
  const raw = text.trim().replace(/[.,;!?\s]+$/, "");
  if (!raw) return refuse("say when it should run");
  const fields = raw.split(/\s+/);
  if (fields.length === 5 && /^[\d*,/-]+$/.test(fields[0]!) && /^[\d*,/-]+$/.test(fields[1]!) && fields.every((f) => /^[\w*,/-]+$/.test(f))) {
    const cron = fields.join(" ");
    if (!validCron(cron)) return refuse(`"${raw}" isn't a valid cron line (minute hour day month weekday)`);
    if (!cronOf(cron).nextRun(SCAN_FROM)) return refuse(`"${raw}" never fires: that month has no such day`);
    return checked([cron]);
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
  if (/\bor\b/.test(s)) return refuse("'or' can't be said exactly in a schedule (it would run at both); give each time its own schedule, or list them with 'and'");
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
    if (monthlyDow !== null) return refuse("one schedule has one monthly rule; give the weekday and the date their own schedules ('the first Monday of every month at 9', then 'every month on the 20th at 9')");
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
  // Days on both sides of a time ("every Monday at 8 and every Friday at 9"): one schedule has one set of days, so it would run each time on each day.
  if (dayAt.some((d) => timeAt.some((t) => t < d)) && dayAt.some((d) => timeAt.some((t) => t > d))) return refuse("one schedule has one set of days and times; give each its own schedule ('every Monday at 8', then 'every Friday at 9')");

  const left = s.replace(/\b(?:every|each|on|at|the|of|and|from|to|then|a|day|days|month|monthly|weekly|daily)\b/g, " ").replace(/[,;&-]/g, " ").replace(/\s+/g, " ").trim();
  if (left) return refuse(`I didn't understand "${left}"`);

  if (dom !== null && (dow || every || window)) return refuse("a day of the month takes a time of day only: 'every month on the 1st at 9:00'");
  // "monthly at 9am" or "weekly at 9am" would silently become every day: ask for the day it means.
  if (monthly && dom === null) return refuse("a monthly schedule needs the day it runs ('every month on the 1st at 9:00', or 'the first Monday of every month at 9')");
  if (weekly && !dow) return refuse("a weekly schedule needs the weekday it runs ('every Monday at 9:00', or 'every Monday and Thursday at 7:30pm')");
  if (every) {
    if (at.length) return refuse("pick either a repeat ('every 2 hours') or times of day ('at 8:00 and 16:00'), not both");
    const stepMinutes = every.unit === "min" ? every.n : every.n * 60;
    if (every.unit === "min" && 60 % every.n !== 0) return refuse(`every ${every.n} minutes doesn't divide the hour evenly; use 15, 20, 30 or 60`);
    if (every.unit === "hour" && 24 % every.n !== 0) return refuse(`every ${every.n} hours doesn't divide the day evenly; use 1, 2, 3, 4, 6, 8, 12 or 24`);
    const [start, end] = window ?? [0, 1440];
    const times: number[] = [];
    for (let t = start; t < end; t += stepMinutes) times.push(t);
    const list = dow ?? [0, 1, 2, 3, 4, 5, 6];
    const df = list.length === 7 ? "*" : dowField(list);
    const crons = cronLines(times, `* * ${df}`);
    return checked(crons);
  }
  if (window) return refuse("a window ('between 9:00 and 17:00') goes with a repeat: 'every 30 minutes between 9:00 and 17:00'");
  if (!at.length) return refuse(dom !== null || dow ? "say a time of day: 'at 9:00'" : "I couldn't find when it should run");
  const times = [...new Set(at)].sort((a, b) => a - b);
  if (dom !== null) {
    const tail = monthlyDow !== null ? `${dom} * ${monthlyDow}` : `${dom} * *`;
    return checked(cronLines(times, tail));
  }
  const list = dow ?? [0, 1, 2, 3, 4, 5, 6];
  const df = list.length === 7 ? "*" : dowField([...new Set(list)]);
  return checked(cronLines(times, `* * ${df}`));
}
