// iTIP replies as they arrive in Gmail: the `text/calendar` part of a message (inline, or an attachment such as invite.ics) whose METHOD
// is REPLY (an attendee's answer) or COUNTER (their proposed new time). Read in code, never by a model: the event's UID, RECURRENCE-ID,
// attendee, answer and proposed times are exactly what the message says. Times are UTC instants.
import { validZone, wallInstant } from "./zones.js";

export type Itip = {
  method: "REPLY" | "COUNTER";
  uid: string;
  /** The occurrence of a recurring series the message is about (UTC instant); absent for a whole event or series. */
  recurrence_id?: string;
  attendee: string;
  /** The attendee's PARTSTAT, lower-cased (accepted, declined, tentative, needs-action). */
  response?: string;
  /** COUNTER: the proposed time. */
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

/** The iTIP REPLY or COUNTER in a calendar file, or undefined (another method, no event, no attendee). */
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
