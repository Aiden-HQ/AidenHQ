// A schedule and a clock time in the owner's words, once for the Board and the kernel: what the Board shows is what an agent is
// told to say. Plain functions with no imports, so the browser bundles them.

export type ClockFormat = "12h" | "24h";

export const SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const PLURAL = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const NTH = ["first", "second", "third", "fourth"];
const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : NaN);

/** "8:45 AM" (12h) or "08:45" (24h): the owner's clock. */
export function clockWords(hour: number, minute: number, fmt: ClockFormat = "12h"): string {
  const mm = String(minute).padStart(2, "0");
  return fmt === "24h" ? `${String(hour).padStart(2, "0")}:${mm}` : `${hour % 12 || 12}:${mm} ${hour < 12 ? "AM" : "PM"}`;
}

export const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10 > 3 ? 0 : n % 10]}`;
export const andList = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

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

/**
 * A cron line in plain words ("weekdays 8:45 AM", "every 4h", "every 30 min, 8:00 AM to 8:59 PM"); the cron itself when it's
 * unusual. `at`: as a sentence says it ("weekdays at 8:45 AM").
 */
export function describeCron(cron: string, fmt: ClockFormat = "12h", at = false): string {
  const clock = (h: number, m = 0) => clockWords(h, m, fmt);
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return cron;
  const [m = "", h = "", dom = "", mon = "", dow = ""] = f;
  const months = monthsText(mon);
  if (months === null) return cron;
  const on = days(dow);
  if (!on) return cron;
  const tail = `${on === "daily" ? "" : `, ${on}`}${months ? `, ${months}` : ""}`;
  let every;
  if ((every = /^\*\/(\d+)$/.exec(m)) && dom === "*") {
    // A step that doesn't divide the hour (every 45) restarts at :00, so the line itself is what is true.
    if (60 % Number(every[1]) !== 0) return cron;
    const range = /^(\d+)-(\d+)$/.exec(h);
    if (h === "*") return `every ${every[1]} min${tail}`;
    if (range) return `every ${every[1]} min, ${clock(Number(range[1]))} to ${clock(Number(range[2]), 59)}${tail}`;
    return cron;
  }
  if (!/^\d+$/.test(m)) return cron;
  const stepped = /^(\d+)-(\d+)\/(\d+)$/.exec(h);
  if (stepped && dom === "*") return `every ${stepped[3]}h, ${clock(Number(stepped[1]), Number(m))} to ${clock(Number(stepped[2]), Number(m))}${tail}`;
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
  return `${on}${months ? `, ${months}` : ""} ${at ? "at " : ""}${times}`;
}
