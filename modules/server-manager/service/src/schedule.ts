// The schedule (spec §12): per-machine due slots in the instance's timezone (DST read by the wall clock), missed runs coalesced, a weekly pass and an hourly check in one slot run once as the larger (a full patch),
// and one durable record per slot so a restart can't start a slot twice. Nothing here touches a host: the service records the slot before the run and marks it done after.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Machine } from "./config.ts";

export interface Slot { machine: string; kind: "security" | "full"; slot: string }

interface SlotRow { key: string; machine: string; kind: string; slot: string; started_at: string; done_at?: string; ok?: boolean; detail?: string }

/** The wall clock in a zone: local date, weekday (0 Sun…6 Sat) and minutes of the day. A DST-skipped time doesn't exist, so the caller walks minutes forward to the first `at` at or past the due minute (the §12 skip rule). */
export function localParts(at: Date, timeZone: string): { date: string; weekday: number; minutes: number } {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(at);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { date: `${get("year")}-${get("month")}-${get("day")}`, weekday: weekday < 0 ? 0 : weekday, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

/** The local calendar date `back` days before `date`, by calendar arithmetic, never `at - back * 86_400_000`: on a 25-hour fall-back day that lands on the same date and would accept its later slot early. */
function localDay(date: string, back: number): { date: string; weekday: number } {
  const [y, m, d] = date.split("-").map(Number);
  const at = new Date(Date.UTC(y!, m! - 1, d! - back, 12));
  const two = (n: number) => String(n).padStart(2, "0");
  return { date: `${at.getUTCFullYear()}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())}`, weekday: at.getUTCDay() };
}

export const DAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

const hhmm = (s: string) => { const m = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(s); if (!m) throw new Error(`not a time: ${s}`); return Number(m[1]) * 60 + Number(m[2]); };

const hm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** The slots at or before `at`: the latest hourly (or N-minutely) check of the local day and the latest weekly occurrence; a run missed while down is these two, never one per hour (§12). `firstSeen`: a weekly occurrence older than the machine's listing is not missed. */
function dueSince(m: Machine, at: Date, timeZone: string, firstSeen?: Date): { security?: string; weekly?: string } {
  const now = localParts(at, timeZone);
  const out: { security?: string; weekly?: string } = {};
  const step = m.security_minutes;
  const lastCheck = Math.floor(now.minutes / step) * step;
  // Quiet start (§9): the first check is the first interval strictly after the machine was listed (added at 10:00:30 is due at 11:00, not for the 10:00 slot).
  const seen = firstSeen ? localParts(firstSeen, timeZone) : undefined;
  const listedBeforeThisSlot = !seen || seen.date < now.date || (seen.date === now.date && seen.minutes < lastCheck);
  if (listedBeforeThisSlot) out.security = `${now.date}@${hm(lastCheck)}`;
  const want = hhmm(m.weekly_time), day = DAY_INDEX[m.weekly_day] ?? 1;
  for (let back = 0; back < 8; back += 1) {
    const p = localDay(now.date, back);
    if (p.weekday !== day) continue;
    // Today's slot is due once the local clock reaches it; an earlier date's is a missed pass. The date is walked, so "earlier" is a calendar day, not 24 elapsed hours on a DST day.
    if (back === 0 && now.minutes < want) continue;
    // The weekly pass is due only for a day the machine was already listed on (quiet start, §9).
    if (seen) {
      if (`${p.date}` < seen.date || (`${p.date}` === seen.date && want <= seen.minutes)) continue;
    }
    out.weekly = `${p.date}@${m.weekly_time}`;
    break;
  }
  return out;
}

/** What a machine is due for now: nothing or one slot. A weekly pass and a check in the same wall-clock slot are one `full` run (§12; the weekly read includes the check's). A started slot is never due again. */
export function dueFor(m: Machine, at: Date, timeZone: string, store: SlotStore): Slot | undefined {
  if (!m.enabled) return undefined;
  const d = dueSince(m, at, timeZone, store.seenAt(m.name));
  const weekly = d.weekly ? { kind: "full" as const, slot: d.weekly } : undefined;
  const check = d.security ? { kind: "security" as const, slot: d.security } : undefined;
  // The whole slot, date included: Monday 03:00 weekly and Tuesday 03:00 check share a time of day but are different slots; comparing only the time would coalesce them.
  const sameSlot = Boolean(weekly && check && weekly.slot === check.slot);
  // Same slot, both due: one run, the larger; the check never runs a second time at that instant, not even after the pass is done.
  if (sameSlot) return store.has(m.name, "full", weekly.slot) ? undefined : { machine: m.name, kind: "full", slot: weekly.slot };
  if (weekly && !store.has(m.name, "full", weekly.slot)) return { machine: m.name, kind: "full", slot: weekly.slot };
  if (check && !store.has(m.name, "security", check.slot)) return { machine: m.name, kind: "security", slot: check.slot };
  return undefined;
}


/** The durable slot records (§12), `<machine>:<kind>:<slot>`, written before the run and marked done after: a restart neither repeats a done slot nor forgets a started one (resolved from the host's state before a retry: `dpkg --audit`, the boot ID). */
export class SlotStore {
  private readonly file: string;
  private rows: Record<string, SlotRow>;
  private readonly first: Record<string, string> = {};
  private readonly seenFile: string;
  constructor(dir: string) {
    this.file = join(dir, "due-slots.json");
    this.seenFile = join(dir, "machines-seen.json");
    mkdirSync(dirname(this.file), { recursive: true });
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8"));
      this.rows = v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch { this.rows = {}; }
    try {
      const v = JSON.parse(readFileSync(this.seenFile, "utf8"));
      if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(this.first, v);
    } catch { /* no machine has been seen yet */ }
  }
  private saveSeen(): void {
    const tmp = `${this.seenFile}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.first, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.seenFile);
  }
  private key(machine: string, kind: string, slot: string) { return `${machine}:${kind}:${slot}`; }
  /** When the machine was first listed, written once and durably, so a weekly pass that predates it is not read as missed. */
  seenAt(machine: string): Date | undefined {
    const r = this.first[this.key(machine, "", "")] ?? undefined;
    return r ? new Date(r) : undefined;
  }
  markSeen(machine: string, at = new Date()): Date {
    const k = this.key(machine, "", "");
    if (!this.first[k]) { this.first[k] = at.toISOString(); this.saveSeen(); }
    return new Date(this.first[k]!);
  }
  has(machine: string, kind: string, slot: string): boolean { return this.key(machine, kind, slot) in this.rows; }
  get(machine: string, kind: string, slot: string): SlotRow | undefined { return this.rows[this.key(machine, kind, slot)]; }
  all(): SlotRow[] { return Object.values(this.rows).sort((a, b) => a.key.localeCompare(b.key)); }
  start(s: Slot, at = new Date()): boolean {
    const key = this.key(s.machine, s.kind, s.slot);
    if (key in this.rows) return false;
    this.rows[key] = { key, machine: s.machine, kind: s.kind, slot: s.slot, started_at: at.toISOString() };
    this.save();
    return true;
  }
  /** Marks a started slot done with the run's result. Unknown keys are recorded, so a crash between start and finish is visible. */
  finish(s: Slot, ok: boolean, detail = "", at = new Date()): void {
    const key = this.key(s.machine, s.kind, s.slot);
    const row = this.rows[key] ?? { key, machine: s.machine, kind: s.kind, slot: s.slot, started_at: at.toISOString() };
    this.rows[key] = { ...row, done_at: at.toISOString(), ok, ...(detail ? { detail: detail.slice(0, 300) } : {}) };
    this.save();
  }
  /** Forgets a started slot that never ran (a transient filing failure, e.g. kernel unreachable), so the next tick files it instead of losing the hour as "done, failed". */
  release(s: Slot): void {
    const key = this.key(s.machine, s.kind, s.slot);
    if (!(key in this.rows)) return;
    delete this.rows[key];
    this.save();
  }
  unfinished(): SlotRow[] { return this.all().filter((r) => !r.done_at); }
  /** At startup, releases every slot a previous process started and never finished: a crash between `start` and `finish` would leave it "started" for good and `dueFor` would skip it (a missed weekly pass not again for a week).
   * The next tick files a fresh record whose plan re-derives the set from the host (§12). Only before the first tick: within one process an unfinished row is a run in flight. */
  reconcile(): SlotRow[] {
    const left = this.unfinished();
    if (!left.length) return left;
    for (const r of left) delete this.rows[r.key];
    this.save();
    return left;
  }
  prune(before: Date): void {
    let changed = false;
    for (const [k, r] of Object.entries(this.rows)) if (r.done_at && new Date(r.done_at) < before) { delete this.rows[k]; changed = true; }
    if (changed) this.save();
  }
  private save(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.rows, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

