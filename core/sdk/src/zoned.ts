// Time-zone arithmetic on Intl alone (no date library): the wall clock, the UTC offset and the instants of an IANA zone.

const readers = new Map<string, Intl.DateTimeFormat>();

function reader(zone: string): Intl.DateTimeFormat {
  let f = readers.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    readers.set(zone, f);
  }
  return f;
}

/** `zone` if the runtime knows it, else UTC, so a label and its offset still agree. */
export function zoneOrUtc(zone: string | undefined): string {
  try {
    reader(zone ?? "UTC");
    return zone ?? "UTC";
  } catch {
    return "UTC";
  }
}

export const validZone = (zone: string | undefined): zone is string => {
  if (!zone) return false;
  try {
    reader(zone);
    return true;
  } catch {
    return false;
  }
};

/** The one Intl read: what `zone`'s wall clock shows at the instant `at` (epoch ms), and the offset from UTC that gives. */
function wallAt(at: number, zone: string): { date: string; time: string; offset: number } {
  const p = Object.fromEntries(reader(zoneOrUtc(zone)).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  const second = Math.floor(at / 1000) * 1000;
  const date = `${String(p.year).padStart(4, "0")}-${p.month}-${p.day}`;
  return { date, time: `${p.hour}:${p.minute}:${p.second}`, offset: Date.parse(`${date}T${p.hour}:${p.minute}:${p.second}Z`) - second };
}

/** `zone`'s offset from UTC at the instant `at` (epoch ms), in milliseconds. */
export const offsetMs = (at: number, zone: string): number => wallAt(at, zone).offset;

/** `iso` in `zone` with the offset `zone` has at that instant ("2026-11-16T18:30:00+04:00"): a vendor can return `dateTime` in the calendar's zone, not the event's, so the offset is recomputed. Unknown or missing zone falls back to UTC. */
export function renderInZone(iso: string, zone: string | undefined): string {
  const epochMs = Date.parse(iso);
  if (Number.isNaN(epochMs)) return iso;
  const { date, time, offset } = wallAt(epochMs, zoneOrUtc(zone));
  // A historical offset with seconds has no ISO form that parses back: the same instant in UTC.
  if (offset % 60_000 !== 0) return new Date(epochMs).toISOString();
  const mins = Math.abs(offset) / 60_000;
  const [h, m] = [Math.floor(mins / 60), mins % 60].map((n) => String(n).padStart(2, "0"));
  const millis = epochMs % 1000;
  return `${date}T${time}${millis ? `.${String(millis).padStart(3, "0")}` : ""}${offset < 0 ? "-" : "+"}${h}:${m}`;
}

/**
 * The instant at which `zone`'s wall clock reads `date` (YYYY-MM-DD) plus `minutes`. A repeated hour (clocks going back) takes
 * its first occurrence; a skipped hour (clocks going forward) has no instant: undefined.
 */
export function wallOn(date: string, minutes: number, zone: string): number | undefined {
  const wall = Date.parse(`${date}T00:00:00Z`) + minutes * 60_000;
  const valid = new Set<number>();
  for (const o of new Set([offsetMs(wall - 86_400_000, zone), offsetMs(wall + 86_400_000, zone)])) {
    const t = wall - o;
    if (offsetMs(t, zone) === o) valid.add(t);
  }
  return valid.size ? Math.min(...valid) : undefined;
}

export function wallInstant(dateTime: string, zone: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/.exec(dateTime);
  const t = m ? wallOn(m[1]!, Number(m[2]) * 60 + Number(m[3]), zone) : undefined;
  if (t === undefined) throw new Error(`${dateTime} is not a time that exists on ${zone}'s clock`);
  return t + Number(m![4] ?? 0) * 1000 + Math.round(Number(m![5] ?? 0) * 1000);
}

/** The calendar date (YYYY-MM-DD) the instant `at` falls on in `zone`. */
export const dateIn = (at: number, zone: string): string => wallAt(at, zone).date;

export const nextDate = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * An ISO date-time as an instant: one carrying `Z` or an offset is taken as written; one without is read on `zone`'s
 * wall clock. A vendor omits the offset when it sends the event's `timeZone`, and `Date.parse` would then read the string
 * in the server's zone, shifting the instant. A wall time the zone skips (clocks going forward) is left as written.
 */
export function instantIn(iso: string, zone: string | undefined): string {
  if (/[Zz]$|[+-]\d\d:?\d\d$/.test(iso)) return iso;
  try {
    return new Date(wallInstant(iso, zoneOrUtc(zone))).toISOString();
  } catch {
    return iso;
  }
}

/** The first instant `date` exists on `zone`'s wall clock: its midnight, or the first quarter hour after it when midnight is skipped (Santiago's clocks go forward at 00:00). Undefined when none of the first two hours exists. */
function dayStart(date: string, zone: string): number | undefined {
  for (let m = 0; m <= 120; m += 15) {
    const t = wallOn(date, m, zone);
    if (t !== undefined) return t;
  }
  return undefined;
}

/** `date` (YYYY-MM-DD) when it is a real calendar date, else a throw naming it: `2026-02-30` must not roll to March. */
function calendarDate(date: string): string {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : NaN;
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== date) throw new Error(`day ${date} is not a calendar date`);
  return date;
}

/**
 * The instants `date` starts and the next date starts, on `zone`'s wall clock: the owner's own day. A date the zone skips
 * whole is an empty window.
 */
export function dayBounds(date: string, zone: string): [string, string] {
  calendarDate(date);
  const next = nextDate(date);
  const start = dayStart(date, zone);
  const end = dayStart(next, zone);
  const endMs = end ?? Date.parse(`${next}T00:00:00Z`);
  return [new Date(start ?? endMs).toISOString(), new Date(endMs).toISOString()];
}
