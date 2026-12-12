// Server manager's own rows (its module schema): one row per machine (its last readout, when the schedule first saw it, a pending
// reboot), the schedule's durable slot records and every maintenance run. Every statement is plain SQL on the module's own tables; nothing here is a key, an address or a
// package list.
import { isMap } from "@aidenhq/core-sdk";
import type { HostApi } from "@aidenhq/core-sdk";
import type { Slots } from "./schedule.ts";
import type { PendingReboot } from "./reboots.ts";

type Query = HostApi["db"]["query"];
export type Row = Record<string, unknown>;

/** A slot offered and never finished (its run was never asked for, or its answer was lost) is released after this long, so it is due again. */
const SLOT_STALE_HOURS = 12;
const SLOT_KEEP_DAYS = 30;

/** What one machine row holds: the last readout (null before a first check), the host key that check saw, when the schedule first listed it, and a pending reboot. */
interface MachineRow {
  row: Row;
  fingerprint: string | null;
  seenAt: Date | undefined;
  pending: (PendingReboot & { fingerprint: string | null }) | undefined;
}

const asDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
const asRow = (v: unknown): Row | null => (isMap(v) ? v : null);

export async function putStatus(q: Query, e: { machine: string; row: Row; fingerprint: string | null }): Promise<void> {
  await q(
    `insert into machines (machine, row, fingerprint) values ($1, $2, $3)
     on conflict (machine) do update set row = excluded.row, fingerprint = excluded.fingerprint`,
    [e.machine, JSON.stringify(e.row), e.fingerprint],
  );
}

/** Every machine's row, in one read. */
export async function allMachines(q: Query): Promise<Map<string, MachineRow>> {
  const { rows } = await q("select machine, row, fingerprint, seen_at, pending, pending_fingerprint, noted_at, offered_at from machines order by machine");
  return new Map(rows.map((r) => [String(r.machine), {
    row: asRow(r.row) ?? {},
    fingerprint: typeof r.fingerprint === "string" ? r.fingerprint : null,
    seenAt: r.seen_at === null ? undefined : asDate(r.seen_at),
    pending: typeof r.pending === "string" ? { pending: r.pending, fingerprint: typeof r.pending_fingerprint === "string" ? r.pending_fingerprint : null, noted_at: asDate(r.noted_at), offered: r.offered_at !== null } : undefined,
  }]));
}

/** After the owner re-pins a changed host key: the machine's state reads ok again until the next check says otherwise. */
export async function markPinned(q: Query, machine: string): Promise<void> {
  await q(`update machines set row = jsonb_set(row - 'fingerprint', '{state}', '"ok"') where machine = $1 and row is not null`, [machine]);
}

/** Drops the records of machines the settings no longer list, so a removed machine is not shown and a re-added one starts fresh (its quiet start applies again). */
export async function retireStatus(q: Query, listed: string[]): Promise<void> {
  await q("delete from machines where not (machine = any($1))", [listed]);
}

/** When the schedule first listed the machine: set by the first pass that sees it, and read back by every later one. */
export async function markSeen(q: Query, machine: string): Promise<Date> {
  const r = await q("insert into machines (machine, seen_at) values ($1, now()) on conflict (machine) do update set seen_at = coalesce(machines.seen_at, now()) returning seen_at", [machine]);
  return asDate(r.rows[0]?.seen_at);
}

/** The records the schedule reads for one machine, as plain lookups. */
export async function slotsOf(q: Query, machine: string, seenAt: Date): Promise<Slots> {
  // A waiting slot has had its inventory check but no offer: it is still due.
  const started = (await q("select kind, slot from slots where machine = $1 and not waiting", [machine])).rows;
  const keys = new Set(started.map((r) => `${String(r.kind)}\n${String(r.slot)}`));
  return { seenAt: () => seenAt, has: (_m, kind, slot) => keys.has(`${kind}\n${slot}`) };
}

export async function startSlot(q: Query, s: { machine: string; kind: string; slot: string }): Promise<boolean> {
  const r = await q("insert into slots (machine, kind, slot) values ($1, $2, $3) on conflict do nothing", [s.machine, s.kind, s.slot]);
  return r.rowCount === 1;
}

export async function slotWaiting(q: Query, s: { machine: string; kind: string; slot: string }): Promise<boolean> {
  return (await q("select 1 from slots where machine = $1 and kind = $2 and slot = $3 and waiting", [s.machine, s.kind, s.slot])).rowCount === 1;
}

/** The slot's inventory check ran and its patch waits for the quiet window. */
export async function waitSlot(q: Query, s: { machine: string; kind: string; slot: string }): Promise<void> {
  await q("update slots set waiting = true, detail = 'checked: a security update waits for the quiet window' where machine = $1 and kind = $2 and slot = $3 and done_at is null", [s.machine, s.kind, s.slot]);
}

/** Takes a waiting slot back into play once its window is open; false when something else did. */
export async function resumeSlot(q: Query, s: { machine: string; kind: string; slot: string }): Promise<boolean> {
  return (await q("update slots set waiting = false, started_at = now() where machine = $1 and kind = $2 and slot = $3 and waiting", [s.machine, s.kind, s.slot])).rowCount === 1;
}

export async function finishSlot(q: Query, s: { machine: string; kind: string; slot: string }, ok: boolean, detail: string): Promise<void> {
  await q("update slots set done_at = now(), ok = $4, detail = $5 where machine = $1 and kind = $2 and slot = $3", [s.machine, s.kind, s.slot, ok, detail.slice(0, 300)]);
}

/** Forgets a started slot that never ran, so the next tick offers it again instead of losing the hour. */
export async function releaseSlot(q: Query, s: { machine: string; kind: string; slot: string }): Promise<void> {
  await q("delete from slots where machine = $1 and kind = $2 and slot = $3 and done_at is null", [s.machine, s.kind, s.slot]);
}

/** Releases every slot offered long ago and never finished, and drops done slots past their keep; returns the slots released. */
export async function tidySlots(q: Query): Promise<{ machine: string; slot: string }[]> {
  const released = await q("delete from slots where done_at is null and started_at < now() - make_interval(hours => $1) returning machine, slot", [SLOT_STALE_HOURS]);
  await q("delete from slots where done_at is not null and done_at < now() - make_interval(days => $1)", [SLOT_KEEP_DAYS]);
  return released.rows.map((r) => ({ machine: String(r.machine), slot: String(r.slot) }));
}

/** A new pending id starts its own 12 hours; the same one keeps its clock and its offered mark. */
export async function notePending(q: Query, machine: string, pending: string, o: { fingerprint: string | null; reoffer?: boolean }): Promise<void> {
  await q(
    `insert into machines (machine, pending, pending_fingerprint, noted_at) values ($1, $2, $3, now())
     on conflict (machine) do update set pending = excluded.pending, pending_fingerprint = excluded.pending_fingerprint,
       noted_at = case when machines.pending = excluded.pending then machines.noted_at else now() end,
       offered_at = case when machines.pending = excluded.pending and not $4 then machines.offered_at else null end`,
    [machine, pending, o.fingerprint, o.reoffer === true],
  );
}

export async function markOffered(q: Query, machine: string): Promise<void> {
  await q("update machines set offered_at = now() where machine = $1 and pending is not null", [machine]);
}

export async function dropPending(q: Query, machine: string): Promise<void> {
  await q("update machines set pending = null, pending_fingerprint = null, noted_at = null, offered_at = null where machine = $1", [machine]);
}

export interface RunRow {
  id: string;
  machine: string;
  action: "patch" | "reboot";
  mode: string | null;
  slot: string | null;
  state: string;
  outcome: Row | null;
  submitted: boolean;
  /** Seconds since the run was recorded. */
  age_s: number;
}

const asRun = (r: Row): RunRow => ({
  id: String(r.id), machine: String(r.machine), action: r.action === "reboot" ? "reboot" : "patch", mode: typeof r.mode === "string" ? r.mode : null,
  slot: typeof r.slot === "string" ? r.slot : null, state: String(r.state), outcome: asRow(r.outcome), submitted: r.submitted === true, age_s: Number(r.age_s ?? 0),
});

export async function putRun(q: Query, r: { id: string; machine: string; action: string; mode: string | null; slot: string | null }): Promise<void> {
  await q("insert into runs (id, machine, action, mode, slot, state) values ($1, $2, $3, $4, $5, 'running') on conflict do nothing", [r.id, r.machine, r.action, r.mode, r.slot]);
}

export async function markSubmitted(q: Query, id: string): Promise<void> {
  await q("update runs set submitted = true where id = $1", [id]);
}

export async function getRun(q: Query, id: string): Promise<RunRow | undefined> {
  const r = (await q("select id, machine, action, mode, slot, state, outcome, submitted, extract(epoch from now() - started_at) as age_s from runs where id = $1", [id])).rows[0];
  return r ? asRun(r) : undefined;
}

/** True when this call moved the run out of `running`; false when something else already had. */
export async function finishRun(q: Query, id: string, state: "done" | "interrupted", outcome: Row | null): Promise<boolean> {
  const r = await q("update runs set state = $2, outcome = $3, finished_at = now() where id = $1 and state = 'running'", [id, state, outcome === null ? null : JSON.stringify(outcome)]);
  return r.rowCount === 1;
}

export async function runningRuns(q: Query): Promise<RunRow[]> {
  return (await q("select id, machine, action, mode, slot, state, outcome, submitted, extract(epoch from now() - started_at) as age_s from runs where state = 'running' order by started_at")).rows.map(asRun);
}

/** The latest run per machine, for the status answer. */
export async function lastRuns(q: Query): Promise<(RunRow & { finished_at: Date | null })[]> {
  const { rows } = await q("select distinct on (machine) id, machine, action, mode, slot, state, outcome, submitted, extract(epoch from now() - started_at) as age_s, finished_at from runs order by machine, started_at desc");
  return rows.map((r) => ({ ...asRun(r), finished_at: r.finished_at === null ? null : asDate(r.finished_at) }));
}
