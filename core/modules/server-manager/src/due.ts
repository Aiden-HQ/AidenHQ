// What the schedule says to do now, as items the agent acts on. Each due slot is written before it is offered and finished after its
// run. The decisions (what a checked slot comes to, what a pending reboot is owed) are pure functions of what was read; `due` is the
// one function that reads, writes and calls the service.
import { isMap } from "@aidenhq/core-sdk";
import type { HostApi } from "@aidenhq/core-sdk";
import { inWindow } from "../service/src/clock.ts";
import type { Machine } from "../service/src/config.ts";
import { expired, rebootDue, type PendingReboot } from "./reboots.ts";
import { bounded, checkOne, syncRuns } from "./runs.ts";
import { dueFor, type Slot } from "./schedule.ts";
import { fleet } from "./service.ts";
import * as db from "./store.ts";
import { type Row } from "./store.ts";

/** How often the upkeep source asks for a due pass (manifest `sources.due`). */
export const UPKEEP_MS = 15 * 60_000;
/** What one scheduled refresh is given: its `apt-get update` bound. A due pass takes as many machines as fit what is left of the call and leaves the rest due for the next pass. */
const REFRESH_MS = 120_000;
const fitsRefresh = (ctx: HostApi): boolean => ctx.call.deadline() - Date.now() - 10_000 >= REFRESH_MS;

/** How a slot ends once its check answered: released to be tried again, finished, held for the quiet window, or offered as a run. */
type SlotEnd = { end: "release" } | { end: "finish"; ok: boolean; detail: string } | { end: "wait" } | { end: "offer"; item: Row };

/** What a checked slot comes to, and the note for the owner if it failed in a way they have not been told (`prior` is the state the machine was in before this check). */
export function afterCheck(m: Machine, slot: Slot, r: Row, inWin: boolean, prior: unknown): { end: SlotEnd; note?: string } {
  const row = isMap(r.row) ? r.row : {};
  if (r.ok !== true) {
    // A weekly pass is tried again next tick; an hourly slot just waits for the next. A new failure is told once.
    const end: SlotEnd = slot.kind === "full" ? { end: "release" } : { end: "finish", ok: false, detail: `check failed: ${String(row.state)}` };
    return prior !== row.state ? { end, note: `${m.name}: the scheduled check failed (${String(row.state)}): ${String(r.detail ?? "").slice(0, 300)}` } : { end };
  }
  const readout = isMap(r.readout) ? r.readout : {};
  const planned = isMap(r.plan) ? r.plan[slot.kind] : undefined;
  const plan: Row = isMap(planned) ? planned : {};
  const count = typeof plan.count === "number" ? plan.count : 0;
  const why = !count ? "nothing to install" : readout.unattended_upgrades === true ? "unattended-upgrades patches this host" : "";
  if (why) return { end: { end: "finish", ok: true, detail: `checked: ${why}` } };
  if (!inWin) return { end: { end: "wait" } };
  if (typeof r.fingerprint !== "string") return { end: { end: "finish", ok: false, detail: "checked: the host presented no key to bind a run to" } };
  return { end: { end: "offer", item: { action: "maintenance_run", machine: m.name, run: { machine: m.name, action: "patch", mode: slot.kind, hash: plan.hash, fingerprint: r.fingerprint, slot: `${slot.kind}|${slot.slot}` }, count } } };
}

/** What a pending reboot is owed now: retired after 12 hours (the record stays, marked offered, so a check that finds the same reboot needed does not start it over), told to the owner once on a machine that asks first, or offered as a run while its window is open. `known` is the host key the machine's last check saw. */
export function afterPending(m: Machine, p: PendingReboot & { fingerprint: string | null }, now: Date, timeZone: string, known: string | null): { drop: string } | { ask: string } | { offer: Row } | undefined {
  if (expired(p, now)) return p.offered ? undefined : { drop: `${m.name}: a pending reboot noted ${p.noted_at.toISOString()} is older than 12 hours and is no longer offered.` };
  if (!p.offered && m.reboot_policy === "ask") return { ask: `${m.name}: a reboot is pending and this machine asks before it reboots: tell the owner, who reboots it from the Servers page.` };
  const id = rebootDue(m, p, now, timeZone);
  const fingerprint = p.fingerprint ?? known;
  return id && fingerprint ? { offer: { action: "maintenance_run", machine: m.name, run: { machine: m.name, action: "reboot", pending_id: id, fingerprint } } } : undefined;
}

export const due = async (_input: unknown, ctx: HostApi): Promise<Row> => {
  const q = ctx.db.query;
  await syncRuns(ctx);
  await db.tidySlots(q);
  const f = await fleet(ctx);
  const now = new Date();
  const items: Row[] = [];
  const notes: string[] = [];
  const enabled = f.machines.filter((m) => m.enabled);
  const held = await db.allStatus(q);
  // The pass starts one machine further along each upkeep interval, so a machine whose refresh is slow or fails does not always take the budget first.
  const first = enabled.length ? Math.floor(now.getTime() / UPKEEP_MS) % enabled.length : 0;
  const listed = [...enabled.slice(first), ...enabled.slice(0, first)];
  for (const m of listed) {
    const seenAt = await db.markSeen(q, m.name);
    const inWin = inWindow(m.quiet_start, m.quiet_end, now, f.timeZone);
    const slot = dueFor(m, now, f.timeZone, await db.slotsOf(q, m.name, seenAt), inWin);
    // A slot already checked while the window was shut stays due, and is not checked again until the window opens.
    const waiting = slot ? await db.slotWaiting(q, slot) : false;
    const claimed = slot && !(waiting && !inWin) && fitsRefresh(ctx) ? await (waiting ? db.resumeSlot(q, slot) : db.startSlot(q, slot)) : false;
    let known = held.get(m.name)?.fingerprint ?? null;
    if (slot && claimed) {
      let r: Row;
      try {
        r = await bounded(REFRESH_MS, `the scheduled check of ${m.name}`, () => checkOne(ctx, m, true));
      } catch (e) {
        // One server's slow or failing refresh does not stop the fleet or strand its slot: the slot is released and tried again next tick.
        await db.releaseSlot(q, slot);
        notes.push(`${m.name}: the scheduled check did not finish: ${e instanceof Error ? e.message.slice(0, 200) : "it failed"}.`);
        continue;
      }
      known = typeof r.fingerprint === "string" ? r.fingerprint : null;
      const { end, note } = afterCheck(m, slot, r, inWin, held.get(m.name)?.row.state);
      if (note) notes.push(note);
      if (end.end === "release") await db.releaseSlot(q, slot);
      else if (end.end === "finish") await db.finishSlot(q, slot, end.ok, end.detail);
      else if (end.end === "wait") await db.waitSlot(q, slot);
      else items.push(end.item);
    }
    const p = await db.pendingReboot(q, m.name);
    const owed = p && afterPending(m, p, now, f.timeZone, known);
    if (!owed) continue;
    if ("drop" in owed) {
      await db.markOffered(q, m.name);
      notes.push(owed.drop);
    } else if ("ask" in owed) {
      await db.markOffered(q, m.name);
      notes.push(owed.ask);
    } else {
      await db.markOffered(q, m.name);
      items.push(owed.offer);
    }
  }
  return { due: items, notes, time_zone: f.timeZone };
};
