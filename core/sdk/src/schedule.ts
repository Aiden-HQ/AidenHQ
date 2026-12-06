// Schedules: one plain-English parser for the routine `schedules` config and the board's schedule fields and preview, and one
// validator for the structured schedule the chat path takes (an agent reads the owner's words; the board checks the object).
// English or a five-field cron in, cron lines plus the schedule in words out. Deterministic and dependency-free; for the
// plain-English parser the time zone stays outside it. A copy of kernel/sdk/src/schedule.ts for the new core (the module
// loader turns routine schedules into cron rows with it); the legacy file stays until phase 9.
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
 * fewer than twice in that time; null when one isn't a valid cron line. Each fire is a real instant in `tz` over the 800 days from
 * today, so the gap is elapsed time (a time a spring-forward change skips isn't fired, and a change already behind isn't counted).
 */
export function maxGapMinutes(crons: string[], tz: string): number | null {
  const lines = crons.map((c) => c.trim().split(/\s+/)).map((f) => (f.length === 5 ? f.map((x, i) => expand(x, i)) : null));
  if (!lines.length || lines.some((l) => !l || l.some((x) => !x))) return null;
  const fires: number[] = [];
  const offset = offsetIn(tz);
  // From today: a past offset change (Kazakhstan's 2024 UTC+6 to UTC+5) isn't a gap a routine running from now will see, so a
  // valid schedule isn't refused for one, while a daylight-saving change ahead is.
  const today = new Date();
  const from = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  for (let i = 0; i < 800; i++) {
    const day = new Date(from + i * 86_400_000);
    const at = new Set<number>();
    // as: the parser's own shape, copied unchanged from kernel/sdk/src/schedule.ts
    for (const l of lines as number[][][]) {
      // as: the parser's own shape, copied unchanged from kernel/sdk/src/schedule.ts
      const [mins, hours, doms, mons, dows] = l as [number[], number[], number[], number[], number[]];
      if (doms.includes(day.getUTCDate()) && mons.includes(day.getUTCMonth() + 1) && dows.some((w) => w % 7 === day.getUTCDay())) for (const h of hours) for (const m of mins) at.add(h * 60 + m);
    }
    for (const t of [...at].sort((a, b) => a - b)) {
      const wall = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), Math.floor(t / 60), t % 60);
      // The zone's offset at that wall time, then again at the instant it implies: a time the change skips has no instant.
      const guess = wall - offset(wall);
      const instant = wall - offset(guess);
      if (offset(instant) !== wall - instant) continue;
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
const englishDays = (list: number[]) =>
  list.join(",") === "1,2,3,4,5" ? "weekdays" : list.join(",") === "0,6" ? "weekends" : andList(list.map((d) => LONG[d]!));
/** A time of day as 24-hour "HH:MM": the form the parser reads back in either clock format. */
const h24 = (t: number) => `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
/** A cron weekday field as the 0-6 days it means, through the parser's own expansion (steps, ranges, names); null if it isn't a weekday field. */
function expandCronDay(field: string): number[] | null {
  const days = expand(field, 4);
  return days ? [...new Set(days.map((d) => d % 7))].sort((a, b) => a - b) : null;
}
/** A weekday field as its number field ("1-5"), names and lists alike; null for one that isn't weekday days. */
function cronDayField(field: string): string | null {
  const days = expandCronDay(field);
  if (!days?.length) return null;
  const out: string[] = [];
  for (let i = 0; i < days.length; ) {
    let j = i;
    while (days[j + 1] === days[j]! + 1) j++;
    if (j - i >= 2) out.push(`${days[i]}-${days[j]}`);
    else for (let k = i; k <= j; k++) out.push(String(days[k]));
    i = j + 1;
  }
  return out.join(",");
}

/** Cron lines as one phrase the parser reads back to the same lines: one line is its own phrase; several must share their day fields. */
function editableEnglish(lines: string[], fmt: ClockFormat): string | null {
  if (lines.length === 1) return lines[0]!;
  // What the lines mean, not how they were spelled: "MON-FRI" is "1-5", and the caller's order is not the parser's.
  // as: the parser's own shape, copied unchanged from kernel/sdk/src/schedule.ts
  const fields = lines.map((l) => (isRefusal(parseSchedule(l, fmt)) ? null : (parseSchedule(l, fmt) as Parsed).crons)).flatMap((cs) => (cs?.length === 1 ? [cs[0]!.split(/\s+/)] : []));
  if (fields.length !== lines.length) return null;
  // A day field by the dates it expands to, not its text: "01-07" is "1-7", and the order the caller wrote is not the parser's.
  const dd = (f: string, i: number) => f === "*" ? "*" : (expand(f, i) ?? []).map(String).join(",");
  const day = (f: string[]) => `${dd(f[2]!, 2)} ${dd(f[3]!, 3)} ${f[4] === "*" ? "*" : expandCronDay(f[4]!)?.join(",")}`;
  if (fields.some((f) => day(f) !== day(fields[0]!))) return null;
  const times = [...new Set(lines.flatMap((l) => timesOf([l]) ?? []))].sort((a, b) => a - b);
  const [, , dom = "*", mon = "*", dow = "*"] = fields[0]!;
  const days = dow === "*" ? [0, 1, 2, 3, 4, 5, 6] : (expandCronDay(dow!) ?? []);
  // The first Monday is "the first Monday of every month", never "the 1st": a week of dates (1-7, 8-14, 15-21, 22-28) on one weekday
  // is a weekday rule, by the dates the field expands to however it is spelled ("1-7", "1,2,3,4,5,6,7", "01-07").
  const doms = expand(dom, 2) ?? [];
  const week = doms.length === 7 && doms[0]! <= 22 && (doms[0]! - 1) % 7 === 0 && doms.every((d, i) => d === doms[0]! + i) ? doms[0]! : null;
  const nthDay = week !== null && dow !== "*" && days.length === 1 ? `the ${NTH[(week - 1) / 7]!} ${LONG[days[0]!]!} of every month` : null;
  // A date ("every month on the 1st at 9:00 and 16:30") and a weekday set each read back; a no-day schedule is "every day".
  const when = nthDay ?? (doms.length === 1 ? `every month on the ${ordinal(doms[0]!)}` : dom !== "*" ? null : mon !== "*" ? null : days.length === 7 ? "every day" : `on ${englishDays(days)}`);
  if (!when) return null;
  const english = `${when} at ${times.map(h24).join(", ")}`;
  const back = parseSchedule(english, fmt);
  // The phrase must mean the same moments, whichever equivalent spelling the caller used: the day fields by the dates and days they
  // expand to ("01-07" is "1-7"), never their text, so a leading zero doesn't make a schedule read back differently.
  const signature = (cs: string[]) => cs.flatMap((c) => { const f = c.split(/\s+/); const d = f[4] === "*" ? ["*"] : (expandCronDay(f[4]!) ?? []); return (timesOf([c]) ?? []).map((t) => `${dd(f[2]!, 2)} ${dd(f[3]!, 3)} ${d.join(",")}@${t}`); }).sort().join("|");
  return !isRefusal(back) && signature(back.crons) === signature(lines) ? english : null;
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

/** The zone's offset from UTC at an instant, in ms (one formatter per caller: a gap check reads thousands of instants). */
function offsetIn(tz: string): (ms: number) => number {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  return (ms) => {
    const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(ms / 1000) * 1000;
  };
}

/**
 * The next `count` instants after `from` a set of cron lines fires in a time zone (for a preview: the board's live runs come from Paperclip).
 * A day of the month and a weekday must both match, as Paperclip's scheduler has it; a time a daylight-saving change skips is left out.
 */
export function nextRuns(crons: string[], tz: string, from: Date, count = 3): Date[] {
  const lines = crons.map((c) => c.trim().split(/\s+/)).map((f) => (f.length === 5 ? f.map((x, i) => expand(x, i)) : null));
  if (lines.some((l) => !l || l.some((x) => !x))) return [];
  const local = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(from);
  // as: the parser's own shape, copied unchanged from kernel/sdk/src/schedule.ts
  const [y, m, d] = ["year", "month", "day"].map((t) => Number(local.find((x) => x.type === t)!.value)) as [number, number, number];
  const out: Date[] = [];
  const offset = offsetIn(tz);
  for (let i = 0; i < 800 && out.length < count; i++) {
    const day = new Date(Date.UTC(y, m - 1, d + i));
    const at = new Set<number>();
    // as: the parser's own shape, copied unchanged from kernel/sdk/src/schedule.ts
    for (const l of lines as number[][][]) {
      // as: the parser's own shape, copied unchanged from kernel/sdk/src/schedule.ts
      const [mins, hours, doms, mons, dows] = l as [number[], number[], number[], number[], number[]];
      if (doms.includes(day.getUTCDate()) && mons.includes(day.getUTCMonth() + 1) && dows.some((w) => w % 7 === day.getUTCDay())) for (const h of hours) for (const mm of mins) at.add(h * 60 + mm);
    }
    for (const t of [...at].sort((a, b) => a - b)) {
      const wall = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), Math.floor(t / 60), t % 60);
      const guess = wall - offset(wall);
      const instant = wall - offset(guess);
      if (offset(instant) !== wall - instant) continue;
      if (instant > from.getTime() && out.length < count) out.push(new Date(instant));
    }
  }
  return out;
}

// ------------------------------------------------------------------ the structured schedule

/**
 * A repeat as the agent that read the owner's words states it, and the board checks it: `every` a cadence ("2 hours",
 * "30 minutes", "1 hour"), `between` a window the repeats stay inside (the end excluded), `days` the days it runs on, and
 * `timezone` the IANA zone its clock times are read in. `every` and `between` go together (a repeat with no window would run
 * through the night); `days` and `timezone` may be left out (every day, the caller's zone). `at` is a time of day for a
 * schedule without `every` ("every weekday at 08:00"). The board never reads the owner's prose: this shape is the schedule.
 */
export interface ScheduleSpec {
  every?: string;
  between?: [string, string];
  days?: string[];
  at?: string;
  /** A five-field cron line (or several, one trigger each): the structured alternative to every/between/at. */
  crons?: string[];
  timezone?: string;
}

/** A validated spec: the same `Parsed` a plain-English schedule gives, its zone, and `english`, the canonical phrase that reads back
 * to the same cron lines (what the board stores, so the owner can open and re-edit it later). */
export type SpecParsed = Parsed & { timezone?: string; english: string };

/** The shape a refusal names, with two examples that work (a tool error or a 400 is a string). */
export const SCHEDULE_SPEC_SHAPE =
  'a schedule like { every: "2 hours", between: ["09:00", "17:00"], days: ["weekdays"], timezone: "Asia/Dubai" }';
const SPEC_EXAMPLES: [string, string] = [
  '{ every: "2 hours", between: ["09:00","17:00"], days: ["weekdays"], timezone: "Asia/Dubai" }',
  '{ every: "30 minutes", between: ["09:00","17:00"], days: ["weekdays"], timezone: "Asia/Dubai" }',
];
const specRefusal = (error: string): Refusal => refuse(error, SPEC_EXAMPLES);

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** The names each weekday accepts, whole: a range or a typo is refused, never read as its first day. */
const DAY_ALIASES = [["sun", "sunday", "sundays"], ["mon", "monday", "mondays"], ["tue", "tues", "tuesday", "tuesdays"], ["wed", "wednesday", "wednesdays"], ["thu", "thur", "thurs", "thursday", "thursdays"], ["fri", "friday", "fridays"], ["sat", "saturday", "saturdays"]];
/** A day list in the structured spec: "weekdays", "weekends", "daily"/"every day", or one weekday's name. */
function specDay(day: string): number | null {
  const d = day.trim().toLowerCase();
  if (d === "weekdays" || d === "weekday") return -1;
  if (d === "weekends" || d === "weekend") return -2;
  if (d === "daily" || d === "every day" || d === "everyday" || d === "day") return -3;
  const i = DAY_ALIASES.findIndex((names) => names.includes(d));
  return i >= 0 ? i : null;
}

/**
 * Validate a structured schedule and turn it into the same `{ crons, words }` a plain-English schedule gives: one cron line
 * per group of times, window end excluded, day list in the weekday field. A repeat needs `between`; a field that isn't valid is
 * refused with the accepted shape and two examples. No owner prose is read here: `timezone` is checked and returned as the zone.
 */
export function scheduleSpec(spec: ScheduleSpec, fmt: ClockFormat = "12h"): SpecParsed | Refusal {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return specRefusal(`a schedule is an object; give ${SCHEDULE_SPEC_SHAPE}`);
  const extra = Object.keys(spec).filter((k) => !["every", "between", "days", "at", "crons", "timezone"].includes(k));
  if (extra.length) return specRefusal(`"${extra[0]}" isn't a schedule field (every, between, days, at, crons, timezone); give ${SCHEDULE_SPEC_SHAPE}`);
  const zone = spec.timezone;
  if (zone !== undefined) {
    if (typeof zone !== "string" || !zone.trim()) return specRefusal("timezone must be an IANA name such as Asia/Dubai");
    // Intl also takes a fixed offset ("+04:00"): the spec takes a named zone, which keeps its daylight-saving rules.
    if (/^[+-]?\d/.test(zone.trim()) || /^(?:utc|gmt)?[+-]\d/.test(zone.trim().toLowerCase())) return specRefusal(`"${zone}" is an offset, not a zone; use an IANA name such as Asia/Dubai or Europe/London`);
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone.trim() });
    } catch {
      return specRefusal(`"${zone}" isn't a time zone; use an IANA name such as Asia/Dubai or Europe/London`);
    }
  }
  const clock = (t: number) => clockWords(Math.floor(t / 60), t % 60, fmt);
  // Cron lines are structure too: exactly the five-field cron the shared parser reads, never English, and measured like a parsed phrase.
  if (spec.crons !== undefined) {
    if (spec.every !== undefined || spec.between !== undefined || spec.at !== undefined || spec.days !== undefined) return specRefusal("give crons alone, or every/between/at and days, not both");
    if (!Array.isArray(spec.crons) || !spec.crons.length || spec.crons.length > 12) return specRefusal("crons is a list of one to twelve five-field cron lines");
    const lines: string[] = [];
    for (const c of spec.crons) {
      // The parser's own grammar, not a narrower one: fields of letters and symbols, spaces between them collapsed.
      const one = typeof c === "string" ? c.trim().split(/\s+/) : [];
      if (one.length !== 5 || one.some((f) => !/^[\w*,/-]+$/.test(f))) return specRefusal(`"${String(c)}" isn't a five-field cron line (minute hour day month weekday)`);
      const p = parseSchedule(one.join(" "), fmt);
      if (isRefusal(p)) return specRefusal(`"${c.trim()}" isn't a valid cron line: ${p.error}`);
      // The parser's own spelling: the same line, however the caller wrote its day names or spacing.
      const cron = p.crons[0]!;
      const f = cron.split(/\s+/);
      if (f[4] !== "*") {
        // The parser echoes a named weekday as written ("MON-FRI"): store its number, so two spellings of one day set are one line.
        const days = cronDayField(f[4]!);
        if (!days) return specRefusal(`"${c.trim()}" isn't a valid cron line: its weekday isn't one`);
        f[4] = days;
      }
      lines.push(f.join(" "));
    }
    // One trigger each: two that fire at the same instant are a double run, which the gap rule refuses everywhere else.
    if (minGapOf(lines) === 0) return specRefusal("two cron lines fire at the same instant; give one trigger per moment");
    // What the board stores must read back to the same lines, so the owner can reopen and save it unchanged: one line is itself
    // English to the parser; several are, only when they share their day fields (one "on <days> at <times>" phrase).
    const english = editableEnglish(lines, fmt);
    if (!english) return specRefusal("crons that don't share their days can't be edited as one schedule; give one cron line");
    return { ...measured(lines, lines.map((c) => describeCron(c, fmt)).join(" and ")), english, ...(zone ? { timezone: zone.trim() } : {}) };
  }

  // The days: every day when none are given.
  let list = [0, 1, 2, 3, 4, 5, 6];
  if (spec.days !== undefined) {
    if (!Array.isArray(spec.days) || !spec.days.length) return specRefusal("days is a list of weekdays, e.g. [\"weekdays\"] or [\"mon\",\"wed\",\"fri\"]");
    const out = new Set<number>();
    for (const d of spec.days) {
      const i = typeof d === "string" ? specDay(d) : null;
      if (i === null) return specRefusal(`"${String(d)}" isn't a day; use "weekdays", "weekends", "daily" or weekday names (mon … sun)`);
      if (i === -1) [1, 2, 3, 4, 5].forEach((x) => out.add(x));
      else if (i === -2) [0, 6].forEach((x) => out.add(x));
      else if (i === -3) [0, 1, 2, 3, 4, 5, 6].forEach((x) => out.add(x));
      else out.add(i);
    }
    if (!out.size) return specRefusal("days must name at least one day");
    list = [...out].sort((a, b) => a - b);
  }
  const df = list.length === 7 ? "*" : dowField(list);

  if (spec.every !== undefined) {
    const raw = typeof spec.every === "string" ? spec.every.trim() : "";
    const m = /^(?:every\s+)?(\d+)\s*(minutes?|mins?|hours?|hrs?|h)$/i.exec(raw);
    if (!m) return specRefusal(`every must be a cadence such as "2 hours" or "30 minutes"; give ${SCHEDULE_SPEC_SHAPE}`);
    const n = Number(m[1]);
    const unit = m[2]!.toLowerCase().startsWith("m") ? "min" : "hour";
    if (unit === "min" && n < MIN_GAP_MINUTES) return specRefusal(`a schedule runs at most every ${MIN_GAP_MINUTES} minutes, not every ${n}`);
    if (unit === "min" && 60 % n !== 0) return specRefusal(`every ${n} minutes doesn't divide the hour evenly; use 15, 20, 30 or 60`);
    if (unit === "hour" && 24 % n !== 0) return specRefusal(`every ${n} hours doesn't divide the day evenly; use 1, 2, 3, 4, 6, 8, 12 or 24`);
    if (spec.at !== undefined) return specRefusal("give either every (a repeat inside between) or at (a time of day), not both");
    if (spec.between === undefined) return specRefusal(`a repeat needs between: the window it stays inside, e.g. ${SCHEDULE_SPEC_SHAPE}`);
    if (!Array.isArray(spec.between) || spec.between.length !== 2 || spec.between.some((x) => typeof x !== "string")) return specRefusal('between is two times of day, e.g. ["09:00", "17:00"]');
    const [a, b] = [clockOf(spec.between[0]!), clockOf(spec.between[1]!)];
    if (a === null || b === null) return specRefusal(`between must be two times of day such as "09:00" and "17:00"`);
    if (b <= a) return specRefusal("between must end after it starts, both the same day (a window can't cross midnight)");
    const step = unit === "min" ? n : n * 60;
    const times: number[] = [];
    for (let t = a; t < b; t += step) times.push(t);
    const lead = unit === "min" ? `Every ${n} min` : n === 1 ? "Every hour" : `Every ${n} hours`;
    const where = [df === "*" ? "" : daysLabel(df), `${clock(a)} to ${clock(b)}`].filter(Boolean);
    const english = [`every ${unit === "min" ? `${n} minutes` : n === 1 ? "hour" : `${n} hours`}`, df === "*" ? "" : `on ${englishDays(list)}`, `between ${h24(a)} and ${h24(b)}`].filter(Boolean).join(" ");
    return { ...measured(cronLines(times, `* * ${df}`), [lead, ...where].join(", ")), english, ...(zone ? { timezone: zone.trim() } : {}) };
  }
  if (spec.between !== undefined) return specRefusal("between goes with every: 'every 30 minutes between 9:00 and 17:00'");
  if (spec.at === undefined) return specRefusal(`say when it runs: every with between, or at a time of day; give ${SCHEDULE_SPEC_SHAPE}`);
  const t = typeof spec.at === "string" ? clockOf(spec.at) : null;
  if (t === null) return specRefusal(`at must be a time of day such as "08:00" or "8am"`);
  const when = `at ${clock(t)}`;
  const english = `${df === "*" ? "every day" : `on ${englishDays(list)}`} at ${h24(t)}`;
  return { ...measured(cronLines([t], `* * ${df}`), df === "*" ? `Every day ${when}` : `${daysLabel(df)} ${when}`), english, ...(zone ? { timezone: zone.trim() } : {}) };
}
