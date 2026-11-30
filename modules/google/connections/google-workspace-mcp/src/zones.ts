// Time-zone arithmetic on Intl alone (no date library): wall clock, UTC offset and instants in an IANA zone.

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

/** Wall clock and UTC offset in `zone` at once; throws on a zone name the runtime doesn't know. */
function zoneFormatter(zone: string): Intl.DateTimeFormat {
  let f = zoneFormatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "longOffset",
    });
    zoneFormatters.set(zone, f);
  }
  return f;
}

/** `zone` if the runtime knows it, else UTC, so the label and the offset still agree. */
export function zoneOrUtc(zone: string | undefined): string {
  try {
    zoneFormatter(zone ?? "UTC");
    return zone ?? "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * `iso` rendered in `zone` with the offset `zone` is on at that instant, e.g.
 * "2026-11-16T18:30:00+04:00". Google returns an event's `dateTime` in the calendar's default zone,
 * not the event's, so the offset has to be recomputed for the zone we label the event with.
 * The instant is kept; an unknown or missing zone falls back to UTC.
 */
export function renderInZone(iso: string, zone: string | undefined): string {
  const epochMs = Date.parse(iso);
  if (Number.isNaN(epochMs)) return iso;
  const parts = Object.fromEntries(zoneFormatter(zoneOrUtc(zone)).formatToParts(new Date(epochMs)).map((p) => [p.type, p.value]));
  // UTC comes out as plain "GMT"; every other zone carries its offset.
  const offset = (parts.timeZoneName ?? "").replace("GMT", "") || "+00:00";
  const millis = epochMs % 1000;
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${millis ? `.${String(millis).padStart(3, "0")}` : ""}${offset}`;
}


/** Whether the runtime knows `zone`. */
export const validZone = (zone: string | undefined): zone is string => {
  if (!zone) return false;
  try {
    zoneFormatter(zone);
    return true;
  } catch {
    return false;
  }
};

/** `zone`'s UTC offset in ms at the instant `at`. */
export function offsetMs(at: number, zone: string): number {
  const m = renderInZone(new Date(at).toISOString(), zone).match(/([+-])(\d\d):(\d\d)$/);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000 : 0;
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

/** The instant of a zone-less date-time ("2026-11-24T15:00" or with seconds) read on `zone`'s wall clock. */
export function wallInstant(dateTime: string, zone: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/.exec(dateTime);
  const t = m ? wallOn(m[1]!, Number(m[2]) * 60 + Number(m[3]), zone) : undefined;
  if (t === undefined) throw new Error(`${dateTime} is not a time that exists on ${zone}'s clock`);
  return t + Number(m![4] ?? 0) * 1000 + Math.round(Number(m![5] ?? 0) * 1000);
}

/** The calendar date (YYYY-MM-DD) at the instant `at` in `zone`. */
export const dateIn = (at: number, zone: string) => renderInZone(new Date(at).toISOString(), zone).slice(0, 10);

/** The next calendar date after `date`. */
export const nextDate = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * An ISO date-time as an instant: one carrying `Z` or an offset is taken as written; one without is read on `zone`'s
 * wall clock. Google omits the offset when it sends the event's `timeZone`, and `Date.parse` would then read the string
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

/**
 * The first instant `date` (YYYY-MM-DD) exists on `zone`'s wall clock, in ms: its midnight, or the first minute after it
 * when midnight is skipped (clocks going forward, as Santiago's do at 00:00). Undefined when the whole date is skipped.
 */
function dayStart(date: string, zone: string): number | undefined {
  for (let m = 0; m < 24 * 60; m++) {
    const t = wallOn(date, m, zone);
    if (t !== undefined) return t;
  }
  return undefined;
}

/** `date` (YYYY-MM-DD) when it is a real calendar date, else a throw naming it: `2026-02-30` must not roll to March. */
export function calendarDate(date: string): string {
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
  if (start === undefined) return [new Date(end ?? Date.parse(`${next}T00:00:00Z`)).toISOString(), new Date(end ?? Date.parse(`${next}T00:00:00Z`)).toISOString()];
  return [new Date(start).toISOString(), new Date(end ?? Date.parse(`${next}T00:00:00Z`)).toISOString()];
}
