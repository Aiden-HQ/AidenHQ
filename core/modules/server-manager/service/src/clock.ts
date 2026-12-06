// The owner's wall clock: the quiet window and the due-slot calendar are read in a timezone the caller names, never the container's.

const minutesOf = (hhmm: string) => {
  const m = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(hhmm);
  if (!m) throw new Error(`not a time: ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
};

/** Whether a moment is in `[start, end)` in the owner's zone, wrapping midnight when end <= start; `start === end` (a hand edit) is the full day, not never. */
export function inWindow(start: string, end: string, at: Date, timeZone: string): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  const now = hour * 60 + minute, from = minutesOf(start), to = minutesOf(end);
  return from === to ? true : from < to ? now >= from && now < to : now >= from || now < to;
}

/** The wall clock in a zone: local date, weekday (0 Sun…6 Sat) and minutes of the day. A DST-skipped time doesn't exist, so the caller walks minutes forward to the first `at` at or past the due minute. */
export function localParts(at: Date, timeZone: string): { date: string; weekday: number; minutes: number } {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(at);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { date: `${get("year")}-${get("month")}-${get("day")}`, weekday: weekday < 0 ? 0 : weekday, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

export const hhmm = (s: string): number => minutesOf(s);
