export { clockOpts, setTimeFormat, stampOpts } from "./time-format.js";
import { useEffect, useState } from "react";
import { clockOpts, stampOpts } from "./time-format.js";

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "5m ago", or the date ("Nov 18") once `ago` has fallen back to one. */
export function agoLabel(iso: string, now = Date.now()): string {
  const a = ago(iso, now);
  return a === "now" ? "just now" : /^\d+[mhd]$/.test(a) ? `${a} ago` : a;
}

/** How long something has been running: "40s", "12m", "1h 5m". */
export function elapsed(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Whether a key press landed where the person is typing (a field, a select or an editable block), so a shortcut stays out of it. */
export const isTyping = (el: EventTarget | null) => el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);

export function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", ...clockOpts() });
}

/** The clock time of an instant in the owner's format ("8:00 AM"), in `timeZone` when given. */
export const clockTime = (iso: string | Date, timeZone?: string) => new Date(iso).toLocaleTimeString(undefined, { ...clockOpts(), timeZone });

/** An instant to the second, for a tooltip ("11/27/2026, 8:00:05 PM"). */
export const stamp = (iso: string) => new Date(iso).toLocaleString(undefined, stampOpts());

/** Labels that say where a task came from; the rest are shown as plain tags. */
export const SOURCE_NAMES: Record<string, string> = {
  "needs-response": "Reply",
  email: "Email",
  "meeting-action": "Meeting",
  todo: "Todo",
  engineer: "Code",
  "needs-review": "Review",
};

/** "Oct 15" for a YYYY-MM-DD date (as written) or an instant (local). */
function shortDate(d: string): string {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T12:00:00`) : new Date(d);
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Paperclip's limit for one attached file. */
export const MAX_FILE = 10 * 1024 * 1024;
export const fileSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** "Thu, Oct 15" for a YYYY-MM-DD date. */
export const dayDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

/** "Thu, Oct 15, 7:00 AM" for an instant, in the board's timezone. */
export function runTime(iso: string, timeZone: string): string {
  return new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", ...clockOpts(), timeZone });
}

/** The date `n` days after a YYYY-MM-DD date. */
export function addDays(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** Today's YYYY-MM-DD in the board's timezone (or the date of `at`). */
export function todayIn(timeZone: string | undefined, at = new Date()): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** "Thu" for a date within a week of `today`, else "Oct 15". */
export const untilLabel = (today: string, date: string) =>
  date <= addDays(today, 7) ? new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { weekday: "short" }) : shortDate(date);

/**
 * Snooze's presets from `today`: tomorrow, in 2 days, Friday (when it's later than that) and next
 * Monday, each date offered once.
 */
export function snoozeOptions(today: string): { label: string; date: string }[] {
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
  const options = [
    { label: "Tomorrow", date: addDays(today, 1) },
    { label: "In 2 days", date: addDays(today, 2) },
    ...(dow >= 1 && dow <= 2 ? [{ label: "Later this week", date: addDays(today, 5 - dow) }] : []),
    { label: "Next week", date: addDays(today, (8 - dow) % 7 || 7) },
  ];
  return options.filter((o, i) => options.findIndex((x) => x.date === o.date) === i);
}

/** Whether the browser knows this IANA zone (a typo in a schedule's zone must not break the page that shows it). */
export const validZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** A run time: the clock time, with the weekday when it isn't today; in `zone` when given and valid, else the browser's. */
export const runAt = (iso: string, zone?: string) => {
  const d = new Date(iso);
  const timeZone = zone && validZone(zone) ? zone : undefined;
  const dayOf = (x: Date) => x.toLocaleDateString("en-CA", { timeZone });
  const day = dayOf(d) === dayOf(new Date()) ? "" : `${d.toLocaleDateString(undefined, { weekday: "short", timeZone })} `;
  return `${day}${clockTime(d, timeZone)}`;
};

/** A media query, live: the phone layout is CSS, and the keys must know which column is in view. */
export function useMedia(query: string) {
  const [on, setOn] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const f = () => setOn(m.matches);
    m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, [query]);
  return on;
}
