// iTIP replies in Gmail: the `text/calendar` part of a message (inline or an attachment such as invite.ics) whose METHOD is REPLY (an attendee's answer) or COUNTER (a proposed time).
// Read in code, never by a model: UID, RECURRENCE-ID, attendee, answer and times are exactly what the message says. Times are UTC instants.

// Time-zone arithmetic on Intl alone, the subset iTIP times need (ported unchanged from the legacy mail feed's zones.ts).

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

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

/** `iso` in `zone` with the offset `zone` has at that instant ("2026-11-16T18:30:00+04:00"): Google returns `dateTime` in the calendar's zone, not the event's, so the offset is recomputed. Unknown or missing zone falls back to UTC. */
export function renderInZone(iso: string, zone: string | undefined): string {
  const epochMs = Date.parse(iso);
  if (Number.isNaN(epochMs)) return iso;
  const parts = Object.fromEntries(zoneFormatter(zoneOrUtc(zone)).formatToParts(new Date(epochMs)).map((p) => [p.type, p.value]));
  // UTC comes out as plain "GMT"; every other zone carries its offset.
  const offset = (parts.timeZoneName ?? "").replace("GMT", "") || "+00:00";
  const millis = epochMs % 1000;
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${millis ? `.${String(millis).padStart(3, "0")}` : ""}${offset}`;
}


export const validZone = (zone: string | undefined): zone is string => {
  if (!zone) return false;
  try {
    zoneFormatter(zone);
    return true;
  } catch {
    return false;
  }
};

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

export function wallInstant(dateTime: string, zone: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/.exec(dateTime);
  const t = m ? wallOn(m[1]!, Number(m[2]) * 60 + Number(m[3]), zone) : undefined;
  if (t === undefined) throw new Error(`${dateTime} is not a time that exists on ${zone}'s clock`);
  return t + Number(m![4] ?? 0) * 1000 + Math.round(Number(m![5] ?? 0) * 1000);
}


export type Itip = {
  method: "REPLY" | "COUNTER";
  uid: string;
  recurrence_id?: string;
  attendee: string;
  response?: string;
  start?: string;
  end?: string;
};

type Prop = { name: string; params: Record<string, string>; value: string };

/** One content line: the name, its parameters and its value. The split is at the first colon outside quotes (`CN="Doe, Jane"`). */
function property(line: string): Prop | undefined {
  let quoted = false, colon = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ":" && !quoted) { colon = i; break; }
  }
  if (colon < 1) return undefined;
  const head = line.slice(0, colon), parts: string[] = [];
  let cur = "";
  quoted = false;
  for (const ch of head) {
    if (ch === '"') quoted = !quoted;
    if (ch === ";" && !quoted) { parts.push(cur); cur = ""; } else cur += ch;
  }
  parts.push(cur);
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: parts[0]!.toUpperCase(), params, value: line.slice(colon + 1) };
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A DATE or DATE-TIME property as a UTC instant: `…Z` is UTC, a TZID is read on that IANA zone's clock, a bare time is UTC, a DATE is its midnight UTC. An unknown zone (Outlook's Windows names) gives no time. */
function instant(p: Prop | undefined): string | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(p?.value.trim() ?? "");
  if (!p || !m) return undefined;
  const [, y, mo, d, h = "00", mi = "00", s = "00", z] = m;
  const wall = `${y}-${mo}-${d}T${h}:${mi}:${s}`;
  const zone = p.params.TZID;
  if (!z && zone && p.params.VALUE !== "DATE") {
    if (!validZone(zone)) return undefined;
    try { return iso(wallInstant(wall, zone)); } catch { return undefined; }
  }
  const ms = Date.parse(`${wall}Z`);
  return Number.isNaN(ms) ? undefined : iso(ms);
}

const mailto = (v: string) => v.trim().replace(/^mailto:/i, "").toLowerCase();

export function parseItip(ics: string): Itip | undefined {
  const lines = ics.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  let method = "", inEvent = false;
  const event: Prop[] = [];
  for (const line of lines) {
    const p = property(line);
    if (!p) continue;
    if (p.name === "BEGIN") { if (p.value.toUpperCase() === "VEVENT" && !event.length) inEvent = true; continue; }
    if (p.name === "END") { if (p.value.toUpperCase() === "VEVENT") inEvent = false; continue; }
    if (inEvent) event.push(p);
    else if (p.name === "METHOD" && !method) method = p.value.trim().toUpperCase();
  }
  if ((method !== "REPLY" && method !== "COUNTER") || !event.length) return undefined;
  const one = (name: string) => event.find((p) => p.name === name);
  const uid = one("UID")?.value.trim();
  const organizer = mailto(one("ORGANIZER")?.value ?? "");
  const attendees = event.filter((p) => p.name === "ATTENDEE");
  // A REPLY names the one attendee who answered; a COUNTER may list the organizer too: the proposer is the one who is not.
  const who = attendees.find((a) => mailto(a.value) !== organizer) ?? attendees[0];
  if (!uid || !who) return undefined;
  const recurrence_id = instant(one("RECURRENCE-ID")), start = instant(one("DTSTART")), end = instant(one("DTEND"));
  const response = who.params.PARTSTAT?.toLowerCase();
  return {
    method, uid, attendee: mailto(who.value),
    ...(recurrence_id ? { recurrence_id } : {}), ...(response ? { response } : {}),
    ...(method === "COUNTER" && start ? { start } : {}), ...(method === "COUNTER" && end ? { end } : {}),
  };
}
