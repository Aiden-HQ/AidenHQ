// Copied from modules/aria/service/src/prefill.ts (both copies take any fix until phase 9).
// What Aria proposes for a new owner's settings from their last weeks of meetings: working hours per weekday and the calendars that block time. Pure code: the model hands the meetings here and never does this arithmetic.
import { DAYS } from "./settings.ts";

export interface Meeting { start: string; end: string; all_day?: boolean }
export interface Suggestion {
  working_hours: Record<(typeof DAYS)[number], string>;
  blocking_calendars: string[];
  based_on: { meetings: number; coverage: number };
}

const WEEKDAY = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const SHORT: readonly string[] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const two = (n: number) => String(n).padStart(2, "0");
const hm = (m: number) => `${two(Math.floor(m / 60))}:${two(m % 60)}`;
function local(at: number, timeZone: string) {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(new Date(at));
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  const day = SHORT.indexOf(get("weekday"));
  return { date: `${get("year")}-${get("month")}-${get("day")}`, day: WEEKDAY[day < 0 ? 0 : day]!, minute: Number(get("hour")) * 60 + Number(get("minute")) };
}

const domain = (email: string) => email.toLowerCase().split("@")[1] ?? "";
/** A quantile of a sorted list, the lower side for the start and the upper for the end, so that at most `p` of the meetings fall outside it. */
const cut = (sorted: number[], p: number, low: boolean) => sorted[low ? Math.floor(sorted.length * p) : Math.ceil(sorted.length * (1 - p)) - 1]!;

/** Hours per weekday cover at least 90% of that weekday's meetings (earliest and latest 5% of starts and ends left outside, rounded outward to the half hour); a weekday with meetings on fewer than two dates is off. */
export function suggest(meetings: Meeting[], opts: { timeZone: string; calendars?: string[] }): Suggestion {
  const rows = meetings.flatMap((m) => {
    if (m.all_day || !/T/.test(m.start) || !/T/.test(m.end)) return [];
    const [s, e] = [Date.parse(m.start), Date.parse(m.end)];
    if (!(e > s)) return [];
    const a = local(s, opts.timeZone), b = local(e, opts.timeZone);
    return [{ day: a.day, date: a.date, from: a.minute, to: b.date === a.date ? b.minute : 24 * 60 - 1 }];
  });
  const hoursOf = (d: (typeof DAYS)[number]): string => {
    const mine = rows.filter((r) => r.day === d);
    if (new Set(mine.map((r) => r.date)).size < 2) return "off";
    const starts = mine.map((r) => r.from).sort((x, y) => x - y), ends = mine.map((r) => r.to).sort((x, y) => x - y);
    const from = Math.floor(cut(starts, 0.05, true) / 30) * 30, to = Math.min(24 * 60 - 1, Math.ceil(cut(ends, 0.05, false) / 30) * 30);
    return to > from ? `${hm(from)}-${hm(to)}` : "off";
  };
  const hours: Suggestion["working_hours"] = { mon: hoursOf("mon"), tue: hoursOf("tue"), wed: hoursOf("wed"), thu: hoursOf("thu"), fri: hoursOf("fri"), sat: hoursOf("sat"), sun: hoursOf("sun") };
  const inside = rows.filter((r) => { const h = hours[r.day]; if (h === "off") return false; const [a = "", b = ""] = h.split("-"); return r.from >= Number(a.slice(0, 2)) * 60 + Number(a.slice(3)) && r.to <= Number(b.slice(0, 2)) * 60 + Number(b.slice(3)); }).length;
  const calendars = [...new Set((opts.calendars ?? []).map((c) => c.trim()).filter(Boolean))].slice(0, 20);
  return { working_hours: hours, blocking_calendars: calendars.length ? calendars : ["primary"], based_on: { meetings: rows.length, coverage: rows.length ? Math.round((inside / rows.length) * 1000) / 1000 : 0 } };
}

const CONSUMER = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "icloud.com", "me.com", "mac.com", "proton.me", "protonmail.com", "aol.com", "gmx.com", "fastmail.com"]);
export const teamDomainOf = (email: string | undefined): string | undefined => { const d = domain(email ?? ""); return d && !CONSUMER.has(d) ? d : undefined; };
