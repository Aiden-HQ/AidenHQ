// Plain-English schedules: the one parser every schedule surface uses (compile, the board's repeats and routine fields, the task
// tools, Aiden's chat path). English or a five-field cron in, cron lines plus the schedule in words out. Deterministic and
// dependency-free; the time zone stays outside it (callers pass it to Paperclip). The board imports @aidenhq/sdk/schedule;
// compile and the kernel import this source.
//
// Paperclip's scheduler takes lists, ranges and steps, and a day of month AND a weekday must both match (the first Monday is days 1-7
// on a Monday). It has no "last day" and no every-other-week: those are refused with the reason, with two examples that work.

export const MIN_GAP_MINUTES = 15;
/** The time of day a day-only schedule ("every Monday") runs at when the owner names none, in minutes: 07:00. */
export const DEFAULT_TIME = 7 * 60;

export type Parsed = { crons: string[]; words: string; perDay: number; minGapMinutes: number };
export type Refusal = { error: string; examples: [string, string] };
export type ClockFormat = "12h" | "24h";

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

// ------------------------------------------------------------------ cron fields

const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;
const NAMES: Record<string, number>[] = [{}, {}, {}, { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }, { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }];

/** The most days each month can have (February's 29th exists in leap years). */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** The values a cron field covers (null when the field isn't valid): lists, ranges, steps, `*`, and names in month and weekday. */
function expand(field: string, i: number): number[] | null {
  const [lo, hi] = RANGES[i]!;
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [span, step, extra] = part.split("/");
    if (extra !== undefined || span === undefined || span === "") return null;
    if (step !== undefined && !(/^\d+$/.test(step) && Number(step) > 0)) return null;
    const val = (s: string) => (/^\d+$/.test(s) ? Number(s) : NAMES[i]![s.toLowerCase()]);
    let a: number | undefined;
    let b: number | undefined;
    if (span === "*") [a, b] = [lo, hi];
    else {
      const ends = span.split("-");
      if (ends.length > 2) return null;
      a = val(ends[0]!);
      b = ends.length === 2 ? val(ends[1]!) : step !== undefined ? hi : a;
    }
    if (a === undefined || b === undefined || a < lo || b > hi || a > b) return null;
    for (let v = a; v <= b; v += step === undefined ? 1 : Number(step)) out.add(v);
  }
  return [...out].sort((x, y) => x - y);
}

/** The minute-of-day values a set of cron lines can fire at (minute × hour; the day fields never bring two runs closer within a day). */
function timesOf(crons: string[]): number[] | null {
  const at = new Set<number>();
  for (const c of crons) {
    const f = c.trim().split(/\s+/);
    if (f.length !== 5) return null;
    const [mins, hours] = [expand(f[0]!, 0), expand(f[1]!, 1)];
    if (!mins || !hours || [2, 3, 4].some((i) => !expand(f[i]!, i))) return null;
    for (const h of hours) for (const m of mins) at.add(h * 60 + m);
  }
  return [...at].sort((a, b) => a - b);
}

/** The smallest gap between consecutive times of day, wrapping past midnight. */
const gapOf = (times: number[]) => (times.length < 2 ? 1440 : Math.min(...times.map((t, i) => (i === times.length - 1 ? times[0]! + 1440 - t : times[i + 1]! - t))));

/** Whether two of the cron lines can fire at the same moment: a time of day they share on a date both match (a day of the month and a weekday must both match). */
function coincide(crons: string[]): boolean {
  const lines = crons.map((c) => c.trim().split(/\s+/).map((x, i) => expand(x, i)));
  if (lines.some((l) => l.length !== 5 || l.some((x) => !x))) return false;
  const share = (a: number[], b: number[]) => a.some((x) => b.includes(x));
  const clock = (l: (number[] | null)[]) => l[1]!.flatMap((h) => l[0]!.map((m) => h * 60 + m));
  // A shared day of the month that exists in a shared month (February has no 30th), and a shared weekday.
  const day = (a: (number[] | null)[], b: (number[] | null)[]) => {
    const months = a[3]!.filter((m) => b[3]!.includes(m));
    return months.some((m) => a[2]!.some((d) => d <= MONTH_DAYS[m - 1]! && b[2]!.includes(d))) && share(a[4]!.map((d) => d % 7), b[4]!.map((d) => d % 7));
  };
  for (let i = 0; i < lines.length; i++) for (let k = i + 1; k < lines.length; k++) if (day(lines[i]!, lines[k]!) && share(clock(lines[i]!), clock(lines[k]!))) return true;
  return false;
}

/** The smallest gap, in minutes, between the times of day a set of cron lines fires at: 0 when two lines fire at the same moment (null when one isn't a valid cron line). */
export function minGapOf(crons: string[]): number | null {
  const times = timesOf(crons);
  if (!times?.length) return null;
  return coincide(crons) ? 0 : gapOf(times);
}

/**
 * The longest gap, in minutes, between two consecutive fires of a set of cron lines (a day of the month and a weekday must both
 * match), read over 800 days of a leap-year calendar so a monthly or yearly line shows its real gap. Infinity when a line fires
 * fewer than twice in that time; null when one isn't a valid cron line. Without a zone, clock times only: a daylight-saving hour
 * is not counted. With a zone, each fire is a real instant there over the 800 days from today, so the gap is elapsed time (a time
 * a spring-forward change skips isn't fired, and a change already behind isn't counted).
 */
export function maxGapMinutes(crons: string[], tz?: string): number | null {
  const lines = crons.map((c) => c.trim().split(/\s+/)).map((f) => (f.length === 5 ? f.map((x, i) => expand(x, i)) : null));
  if (!lines.length || lines.some((l) => !l || l.some((x) => !x))) return null;
  const fires: number[] = [];
  // Clock times read a leap-year calendar, so a monthly or yearly line shows its real gap. A zone reads from today: a past offset
  // change (Kazakhstan's 2024 UTC+6 to UTC+5) isn't a gap a routine running from now will see, so a valid schedule isn't refused
  // for one, while a daylight-saving change ahead is.
  const today = new Date();
  const from = tz ? Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) : Date.UTC(2024, 0, 1);
  for (let i = 0; i < 800; i++) {
    const day = new Date(from + i * 86_400_000);
    const at = new Set<number>();
    for (const l of lines as number[][][]) {
      const [mins, hours, doms, mons, dows] = l as [number[], number[], number[], number[], number[]];
      if (doms.includes(day.getUTCDate()) && mons.includes(day.getUTCMonth() + 1) && dows.some((w) => w % 7 === day.getUTCDay())) for (const h of hours) for (const m of mins) at.add(h * 60 + m);
    }
    for (const t of [...at].sort((a, b) => a - b)) {
      if (!tz) {
        fires.push((i * 1440 + t) * 60_000);
        continue;
      }
      const wall = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), Math.floor(t / 60), t % 60);
      // The zone's offset at that wall time, then again at the instant it implies: a time the change skips has no instant.
      const guess = wall - offsetAt(wall, tz);
      const instant = wall - offsetAt(guess, tz);
      if (offsetAt(instant, tz) !== wall - instant) continue;
      fires.push(instant);
    }
  }
  if (fires.length < 2) return Infinity;
  return Math.max(...fires.slice(1).map((t, i) => t - fires[i]!)) / 60_000;
}

function measured(crons: string[], words: string): Parsed | Refusal {
  const times = timesOf(crons);
  if (!times?.length) return refuse("that isn't a schedule a cron line can say");
  const minGapMinutes = gapOf(times);
  if (minGapMinutes < MIN_GAP_MINUTES)
    return refuse(`it would run every ${minGapMinutes} minutes at times; a schedule runs at most every ${MIN_GAP_MINUTES} minutes (counting past midnight)`, ["every 15 minutes", "every 30 minutes on weekdays between 9:00 and 17:00"]);
  return { crons, words, perDay: times.length, minGapMinutes };
}

// ------------------------------------------------------------------ English

const DAY = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)s?";
const TIME = "(?:noon|midnight|\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)?)";
const NTH_WORD = "(?:first|second|third|fourth|1st|2nd|3rd|4th)";
const dayIndex = (s: string) => ({ sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 })[s.slice(0, 3) as "sun"] as number;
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
    if (!timesOf([cron])) return refuse(`"${raw}" isn't a valid cron line (minute hour day month weekday)`);
    // With the weekday open, only the day of the month picks the date: some chosen month must have a chosen day (a restricted weekday fires on either match).
    if (fields[4] === "*") {
      const [days, months] = [expand(fields[2]!, 2)!, expand(fields[3]!, 3)!];
      if (!months.some((m) => days.some((d) => d <= MONTH_DAYS[m - 1]!))) return refuse(`"${raw}" never fires: that month has no such day`);
    }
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

// ------------------------------------------------------------------ next runs

/** One formatter per zone: a gap check reads a zone's offset at a thousand instants, and building it each time is the cost. */
const offsetFormats = new Map<string, Intl.DateTimeFormat>();

/** The zone's offset from UTC at an instant, in ms. */
function offsetAt(ms: number, tz: string): number {
  let f = offsetFormats.get(tz);
  if (!f) offsetFormats.set(tz, (f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })));
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(ms / 1000) * 1000;
}

/**
 * The next `count` instants after `from` a set of cron lines fires in a time zone (for a preview: the board's live runs come from Paperclip).
 * A day of the month and a weekday must both match, as Paperclip's scheduler has it; a time a daylight-saving change skips is left out.
 */
export function nextRuns(crons: string[], tz: string, from: Date, count = 3): Date[] {
  const lines = crons.map((c) => c.trim().split(/\s+/)).map((f) => (f.length === 5 ? f.map((x, i) => expand(x, i)) : null));
  if (lines.some((l) => !l || l.some((x) => !x))) return [];
  const local = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(from);
  const [y, m, d] = ["year", "month", "day"].map((t) => Number(local.find((x) => x.type === t)!.value)) as [number, number, number];
  const out: Date[] = [];
  for (let i = 0; i < 800 && out.length < count; i++) {
    const day = new Date(Date.UTC(y, m - 1, d + i));
    const at = new Set<number>();
    for (const l of lines as number[][][]) {
      const [mins, hours, doms, mons, dows] = l as [number[], number[], number[], number[], number[]];
      if (doms.includes(day.getUTCDate()) && mons.includes(day.getUTCMonth() + 1) && dows.some((w) => w % 7 === day.getUTCDay())) for (const h of hours) for (const mm of mins) at.add(h * 60 + mm);
    }
    for (const t of [...at].sort((a, b) => a - b)) {
      const wall = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), Math.floor(t / 60), t % 60);
      const guess = wall - offsetAt(wall, tz);
      const instant = wall - offsetAt(guess, tz);
      if (offsetAt(instant, tz) !== wall - instant) continue;
      if (instant > from.getTime() && out.length < count) out.push(new Date(instant));
    }
  }
  return out;
}

// ------------------------------------------------------------------ a schedule inside a message

const ANCHOR = new RegExp(`^(?:every|each|daily|hourly|weekly|monthly|weekdays?|weekends?|${DAY}|the|on)$`, "i");
const DAY_WORD = new RegExp(`^${DAY}$`, "i");
/** Whether a word closes a sentence: "a.m." and "p.m." do only when a capitalised word follows ("at 5 p.m. Then ..."). */
const endsSentence = (w: string, nextRaw?: string) => /[;!?]$/.test(w) || (/\.$/.test(w) && (!/\b[ap]\.m\.$/i.test(w) || /^[A-Z]/.test(nextRaw ?? "")));
/** Whether the words after a found schedule go on with it ("and 8:05", "at 9", "on Fridays"): then the schedule was cut short, not complete. */
function continues(next: string[]): boolean {
  const [n0, n1] = next;
  if (!n0) return false;
  // "every 2" before "weeks" is a repeat the grammar can't say, not the time 2:00.
  if (/^(?:days?|weeks?|months?|years?|minutes?|mins?|hours?|hrs?|fortnights?)$/.test(n0)) return true;
  const more = (w: string) => /^(?:at|on|every|each|between|from|through|until|except|other|plus|weekdays?|weekends?|noon|midnight)$/.test(w) || DAY_WORD.test(w) || /^\d/.test(w);
  // "starting at 9am" cuts a repeat short ("every 2 hours" alone would be midnight-aligned); "starting Monday" does not: the cadence is complete, the start date is only where the owner wants it to begin.
  if (/^(?:starting|beginning)$/.test(n0 ?? "")) return n1 !== undefined && (/^\d/.test(n1) || /^(?:at|from|noon|midnight)$/.test(n1));
  return /^(?:and|or|&)$/.test(n0) ? n1 !== undefined && more(n1) : more(n0);
}
const MONTH_WORD = "(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)";
const ZONE_ABBR = "(?:utc|gmt|[ecmp][sd]t|ist|cet|cest|bst|jst|gst|sgt|hkt|aest|aedt|eet|msk)";
/**
 * Words after a found schedule that narrow it in a way the grammar can't say ("Pacific time", "only in December",
 * "for the next week"): the owner meant something narrower or elsewhere than what was found, so the match is refused, not
 * cut off. Plain trailing words ("summarise my PRs", "and send it to me") are not qualifiers.
 */
const ZONE_WORD = "(?:pacific|eastern|central|mountain|atlantic|alaska|hawaii|local|standard|daylight|british|greenwich|gulf|india|indian|japan|singapore|dubai|london|paris|berlin|tokyo|sydney|new\\s+york|los\\s+angeles)";
/** Places a schedule would silently ignore ("every weekday at 9 in London"): named cities and countries, not app or channel names. */
const PLACE_WORD = "(?:london|paris|berlin|tokyo|sydney|melbourne|dubai|abu\\s+dhabi|singapore|new\\s+york|nyc|los\\s+angeles|san\\s+francisco|chicago|toronto|vancouver|boston|seattle|austin|denver|miami|mumbai|delhi|bangalore|bengaluru|hong\\s+kong|seoul|shanghai|beijing|amsterdam|madrid|barcelona|rome|milan|zurich|lisbon|dublin|stockholm|istanbul|cairo|johannesburg|nairobi|lagos|s[aã]o\\s+paulo|mexico\\s+city|india|japan|china|germany|france|spain|italy|canada|australia|brazil|ireland|the\\s+uk|the\\s+us|the\\s+usa|europe|asia|africa)";
const QUALIFIER = new RegExp(
  `^(?:only\\s+(?:in|on|during|for|every|each|from|between|until|weekdays?|weekends?|${DAY}|${MONTH_WORD})\\b|except|excluding|unless|until|till|during` +
    `|for\\s+(?:the\\s+)?(?:next|first|rest|coming)\\b|for\\s+(?:an?|one|two|three|\\d+)\\s+(?:days?|weeks?|months?|years?|hours?)\\b` +
    `|in\\s+(?:the\\s+)?(?:morning|afternoon|evening|night|summer|winter|spring|fall|autumn|${MONTH_WORD}\\b)` +
    `|(?:in\\s+|at\\s+)?${ZONE_ABBR}\\b|(?:in\\s+|my\\s+|your\\s+|our\\s+)?${ZONE_WORD}(?:\\s+(?:standard|daylight))?\\s+(?:time\\b|zone\\b)|time\\s?zone\\b` +
    `|in\\s+(?:${ZONE_WORD}|${PLACE_WORD})\\b|(?:america|europe|asia|africa|australia|pacific|atlantic|indian)/[a-z_]+)`,
);
/**
 * A conditional opening ("while keeping the report brief", "if anything changed", "only when it's a holiday") is an instruction for
 * the run unless what follows narrows the schedule ("while it's a holiday", "if the first Monday is busy"): then the match is
 * refused. `only` is read with the conditional, not as a qualifier on its own ("only include open PRs" is an instruction).
 */
const CONDITIONAL = /^(?:only\s+)?(?:when|whenever|while|if|once|provided|as\s+long\s+as)\b/;
const TIME_SCOPE = new RegExp(
  `\\b(?:${DAY}|${MONTH_WORD}|weekdays?|weekends?|business\\s+days?|holidays?|time|hour|noon|midnight|morning|afternoon|evening|night|summer|winter|spring|fall|autumn|${ZONE_ABBR}|${ZONE_WORD})\\b|\\d`,
  "i",
);
const NEGATION = /\b(?:don['’]?t|do\s+not|doesn['’]?t|never|stop|stopping|cancel(?:l?ing)?|no\s+longer|not\s+anymore|without|remove|delete|disable|pause|instead\s+of)\b/i;

/** A single quote that could open a quotation: at a word boundary, before a word, and not a closing curly one. */
const opensQuote = (s: string, at: number) => s[at] !== "’" && /(?:^|[\s(\[{])/.test(s[at - 1] ?? " ") && /\S/.test(s[at + 1] ?? " ");
/** A single quote that could close one: a closing curly apostrophe, or one before a space, punctuation or the end. */
const closesQuote = (s: string, at: number) => s[at] === "’" || !/\S/.test(s[at + 1] ?? " ");
/** The first single quote after `at` that could close one. */
const closerAfter = (s: string, at: number) => {
  for (let k = at + 1; k < s.length; k++) if ("'‘’".includes(s[k]!) && closesQuote(s, k)) return k;
  return -1;
};

/**
 * Whether `before` ends inside a quotation: an odd count of `"`, more `“` than `”`, an odd count of backticks, or an unclosed single
 * quote. A single quote opens only when a closer follows it in the message, so a word-initial elision ("send 'em a digest", "'til
 * Friday") opens nothing, and neither does an apostrophe inside a word ("I'll", "don't").
 */
function inQuote(before: string, body: string): boolean {
  if ((before.match(/"/g) ?? []).length % 2 === 1) return true;
  if ((before.match(/`/g) ?? []).length % 2 === 1) return true;
  if ((before.match(/“/g) ?? []).length > (before.match(/”/g) ?? []).length) return true;
  let open = 0;
  for (let at = 0; at < before.length; at++) {
    if (!"'‘’".includes(before[at]!)) continue;
    if (opensQuote(before, at)) {
      if (closerAfter(body, at) > at) open++;
    } else if (open > 0 && closesQuote(before, at)) open--;
  }
  return open > 0;
}

const SCHEDULE_SIGNAL = new RegExp(`\\b(?:every\\s+(?:\\d+|day|hour|week|month|weekday|weekend|${DAY})|each\\s+(?:day|hour|week|month|weekday|weekend|${DAY})|daily|hourly|weekly|monthly|weekdays?|weekends?|noon|midnight|at|between|from|${DAY})\\b|\\d\\s*(?:a\\.?m\\.?|p\\.?m\\.?)|\\d:\\d\\d`, "i");

/**
 * The schedule phrase in a chat message ("please summarise my GitHub every weekday at 8" → "every weekday at 8"), or null when there
 * is none, it follows a negation in its clause ("don't do this every day at 8"), or it sits in quotes or a `>` quote line. The
 * longest run of words the parser accepts, starting at the first word that can begin a schedule.
 */
export function findSchedule(message: string, fmt: ClockFormat = "12h"): { text: string; parsed: Parsed } | null {
  const body = message.split("\n").map((l) => (/^\s*>/.test(l) ? " ".repeat(l.length) : l)).join("\n");
  const tokens = [...body.matchAll(/\S+/g)].map((m) => ({ word: m[0], at: m.index! }));
  for (let i = 0; i < tokens.length; i++) {
    if (!ANCHOR.test(tokens[i]!.word.replace(/^[("'`“]+|[,.;:!?)"'`”]+$/g, ""))) continue;
    for (let j = Math.min(tokens.length, i + 24); j > i; j--) {
      const text = body.slice(tokens[i]!.at, tokens[j - 1]!.at + tokens[j - 1]!.word.length).replace(/[.,;:!?)"'`”]+$/, "");
      if (/[\n]/.test(text)) continue;
      const word = (t?: { word: string }) => (t?.word ?? "").toLowerCase().replace(/^[("'`“]+|[,.;:!?)"'`”]+$/g, "");
      if (/^(?:and|or|&|at|on|every|each|the|of|from|to|between|then)$/.test(word(tokens[j - 1]))) continue; // a schedule doesn't end on a connector
      const parsed = parseSchedule(text, fmt);
      if (isRefusal(parsed)) continue;
      // A bare number after "the" or "on" ("review the 3 open PRs") is a count, not a time of day: a schedule in a message says when with a cadence word, "at", a day, or a clock time (am/pm or a colon).
      if (!SCHEDULE_SIGNAL.test(text)) continue;
      // A schedule cut short by one the parser refuses ("every other Monday at 9", "at 8am and 8:05am") is that refusal, never the shorter one.
      // The next words continue it only within the same sentence and line.
      const gap = j < tokens.length ? body.slice(tokens[j - 1]!.at + tokens[j - 1]!.word.length, tokens[j]!.at) : "";
      const next = tokens.slice(j, j + 2).map(word);
      // After a sentence end nothing continues it; after a line break only an explicit "and <time or day>" does.
      const closed = endsSentence(tokens[j - 1]!.word, tokens[j]?.word);
      const goesOn = closed ? false : /[\n]/.test(gap) ? /^(?:and|or|&)$/.test(next[0] ?? "") && continues(next) : continues(next);
      // What follows in the same sentence may narrow it past what the grammar says: refused whole, never cut off.
      const tail = body.slice(tokens[j - 1]!.at + tokens[j - 1]!.word.length).split(/(?<![ap]\.m)[.;!?\n]/i)[0]!.replace(/^[\s,:()\-–—]+/, "").toLowerCase();
      if (!closed && (QUALIFIER.test(tail) || (CONDITIONAL.test(tail) && TIME_SCOPE.test(tail)))) return null;
      if (goesOn || tokens.slice(Math.max(0, i - 2), i).some((t) => /^(?:other|alternate|alternating|last)$/.test(word(t))) || (i > 0 && /^or$/.test(word(tokens[i - 1])))) return null;
      const before = body.slice(0, tokens[i]!.at);
      const clause = before.split(/[.;!?\n]|\bbut\b/i).at(-1) ?? "";
      if (NEGATION.test(clause)) return null;
      // Inside a quote ('…', "…", “…”, `…`): the words are someone else's example, not the owner's request.
      if (inQuote(before, body)) return null;
      return { text, parsed };
    }
  }
  return null;
}
