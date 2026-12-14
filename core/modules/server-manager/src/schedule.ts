// The schedule: per-machine due slots in the owner's timezone (DST read by the wall clock), missed runs coalesced, and a weekly pass and an
// hourly check in one slot run once as the larger (a full patch). Pure: the slot records it reads are the worker's rows in Postgres.
import { hhmm, localParts } from "../service/src/clock.ts";
import type { Machine } from "../service/src/config.ts";

export interface Slot { machine: string; kind: "security" | "full"; slot: string }

/** What the schedule needs to know of the durable records: when a machine was first listed, and whether a slot was ever started. */
export interface Slots {
  seenAt(machine: string): Date | undefined;
  has(machine: string, kind: string, slot: string): boolean;
}

/** The local calendar date `back` days before `date`, by calendar arithmetic, never `at - back * 86_400_000`: on a 25-hour fall-back day that lands on the same date and would accept its later slot early. */
function localDay(date: string, back: number): { date: string; weekday: number } {
  const [y, m, d] = date.split("-").map(Number);
  const at = new Date(Date.UTC(y!, m! - 1, d! - back, 12));
  const two = (n: number) => String(n).padStart(2, "0");
  return { date: `${at.getUTCFullYear()}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())}`, weekday: at.getUTCDay() };
}

const DAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

const hm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** The slots at or before `at`: the latest hourly (or N-minutely) check of the local day and the latest weekly occurrence; a run missed while down is these two, never one per hour. `firstSeen`: a weekly occurrence older than the machine's listing is not missed. */
function dueSince(m: Machine, at: Date, timeZone: string, firstSeen?: Date): { security?: string; weekly?: string } {
  const now = localParts(at, timeZone);
  const out: { security?: string; weekly?: string } = {};
  const step = m.security_minutes;
  const lastCheck = Math.floor(now.minutes / step) * step;
  // Quiet start: the first check is the first interval strictly after the machine was listed (added at 10:00:30 is due at 11:00, not for the 10:00 slot).
  const seen = firstSeen ? localParts(firstSeen, timeZone) : undefined;
  const listedBeforeThisSlot = !seen || seen.date < now.date || (seen.date === now.date && seen.minutes < lastCheck);
  if (listedBeforeThisSlot) out.security = `${now.date}@${hm(lastCheck)}`;
  const want = hhmm(m.weekly_time), day = DAY_INDEX[m.weekly_day] ?? 1;
  for (let back = 0; back < 8; back += 1) {
    const p = localDay(now.date, back);
    if (p.weekday !== day) continue;
    // Today's slot is due once the local clock reaches it; an earlier date's is a missed pass. The date is walked, so "earlier" is a calendar day, not 24 elapsed hours on a DST day.
    if (back === 0 && now.minutes < want) continue;
    // The weekly pass is due only for a day the machine was already listed on (quiet start).
    if (seen) {
      if (`${p.date}` < seen.date || (`${p.date}` === seen.date && want <= seen.minutes)) continue;
    }
    out.weekly = `${p.date}@${m.weekly_time}`;
    break;
  }
  return out;
}

/** What a machine is due for now: nothing or one slot. A weekly pass and a check in the same wall-clock slot are one `full` run (the weekly read includes the check's). A started slot is never due again. The weekly pass waits for the quiet window (`windowOpen`) and the hourly checks go on meanwhile. */
export function dueFor(m: Machine, at: Date, timeZone: string, slots: Slots, windowOpen = true): Slot | undefined {
  if (!m.enabled) return undefined;
  const d = dueSince(m, at, timeZone, slots.seenAt(m.name));
  const weekly = d.weekly ? { kind: "full" as const, slot: d.weekly } : undefined;
  const check = d.security ? { kind: "security" as const, slot: d.security } : undefined;
  // The whole slot, date included: Monday 03:00 weekly and Tuesday 03:00 check share a time of day but are different slots; comparing only the time would coalesce them.
  const sameSlot = weekly !== undefined && check !== undefined && weekly.slot === check.slot;
  // Same slot, both due: one run, the larger; the check never runs a second time at that instant, not even after the pass is done.
  if (sameSlot) {
    if (slots.has(m.name, "full", weekly.slot)) return undefined;
    if (windowOpen) return { machine: m.name, kind: "full", slot: weekly.slot };
  } else if (weekly && windowOpen && !slots.has(m.name, "full", weekly.slot)) return { machine: m.name, kind: "full", slot: weekly.slot };
  if (check && !slots.has(m.name, "security", check.slot)) return { machine: m.name, kind: "security", slot: check.slot };
  return undefined;
}
