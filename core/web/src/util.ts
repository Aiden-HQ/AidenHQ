export { clockOpts, clockText, displayZone, setDisplayZone, setTimeFormat, stampOpts } from "./time-format.js";
import { useEffect, useState } from "react";
import { clockOpts, displayZone, stampOpts } from "./time-format.js";
import type { Assignee, Bucket, Card } from "./types.js";

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: displayZone() });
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

/** "Researcher", or "Codex" for "Engineer · Codex (gpt-5.5, high effort)". */
export function agentShort(agent: string): string {
  return agent.replace(/^Engineer · /, "").replace(/ \(.*\)$/, "");
}

export function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", ...clockOpts() });
}

/** The clock time of an instant in the owner's format ("8:00 AM"), in `timeZone` when given. */
export const clockTime = (iso: string | Date, timeZone?: string) => new Date(iso).toLocaleTimeString(undefined, { ...clockOpts(), ...(timeZone ? { timeZone } : {}) });

/** An instant to the second, for a tooltip ("11/27/2026, 8:00:05 PM"). */
export const stamp = (iso: string) => new Date(iso).toLocaleString(undefined, stampOpts());

export const PRIORITIES = ["critical", "high", "medium", "low"] as const;
export const PRIORITY_NAMES: Record<string, string> = { critical: "Urgent", high: "High", medium: "Normal", low: "Low" };

/** Short names on cards: "Codex" for "Engineer · Codex". */
export function shortName(a: Assignee | undefined): string {
  if (!a) return "";
  if (a.kind === "me") return "You";
  return a.name.replace(/^Engineer · /, "");
}

/** What an agent is @-mentioned by: its name without spaces (the server matches it). */
export const handleOf = (a: Assignee) => a.name.replace(/\s+/g, "");

/** Labels that say where a task came from; the rest are shown as plain tags. */
export const SOURCE_NAMES: Record<string, string> = {
  "needs-response": "Reply",
  email: "Email",
  "meeting-action": "Meeting",
  todo: "Todo",
  engineer: "Code",
  "needs-review": "Review",
};

export function matches(card: Card, q: string): boolean {
  if (!q) return true;
  const hay = `${card.title} ${card.identifier} ${card.labels.map((l) => l.name).join(" ")}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}

/** "Oct 15" for a YYYY-MM-DD date (as written) or an instant (local). */
export function shortDate(d: string): string {
  // A date as written has no zone to convert (noon, read back in the browser's own); an instant is on the install's calendar.
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return new Date(d).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: displayZone() });
}

/** "Today", "Yesterday" or "Monday, Dec 7" for an instant, on the install's calendar (never the browser's). */
export function dayWords(iso: string, now = new Date()): string {
  const zone = displayZone();
  const day = todayIn(zone, new Date(iso));
  if (day === todayIn(zone, now)) return "Today";
  if (day === addDays(todayIn(zone, now), -1)) return "Yesterday";
  return new Date(iso).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", timeZone: zone });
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

/** When an instant falls, in the board's timezone: "today 8:00 AM", "tomorrow 8:00 AM", "Thu 8:00 AM" within a week, else "Oct 15, 8:00 AM". */
export function dueWords(iso: string, timeZone: string | undefined, now = new Date()): string {
  const at = new Date(iso);
  const time = clockTime(at, timeZone);
  const today = todayIn(timeZone, now), day = todayIn(timeZone, at);
  if (day === today) return `today ${time}`;
  if (day === addDays(today, 1)) return `tomorrow ${time}`;
  if (day > today && day <= addDays(today, 6)) return `${at.toLocaleDateString(undefined, { weekday: "short", timeZone })} ${time}`;
  return `${at.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone })}, ${time}`;
}

/** Where Snooze parks a task until `date`: tomorrow waits in Tomorrow, 2 to 7 days out in Later, further out in Backlog. */
export function parkBucket(today: string, date: string): Bucket {
  return date <= addDays(today, 1) ? "tomorrow" : date <= addDays(today, 7) ? "later" : "backlog";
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

/** A Source line's date ("2026-10-09") or zoned date and time ("2026-11-25T15:13Z", "…+04:00") as the drawer writes dates
 * (`when`, the time_format setting); null otherwise. A time with no zone has no defined clock, so it is shown as written. */
export function sourceDate(v: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2}))?$/.exec(v.trim());
  if (!m) return null;
  if (!m[4]) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) });
  }
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}${m[5]!.length === 5 ? `${m[5]!.slice(0, 3)}:${m[5]!.slice(3)}` : m[5]}`);
  return Number.isNaN(d.getTime()) ? null : when(d.toISOString());
}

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
