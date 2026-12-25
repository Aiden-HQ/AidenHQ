// The schedule: due times in the instance's timezone with DST read by the wall clock, missed runs coalesced, a weekly pass
// and a check in one slot run once as the larger, and one durable record per slot so a restart cannot start the same slot twice.
import { test } from "bun:test";
import assert from "node:assert/strict";
import { localParts } from "../service/src/clock.ts";
import type { Machine } from "../service/src/config.ts";
import { dueFor, type Slot, type Slots } from "../src/schedule.ts";

/** The slot records in memory, with the same rules the module's rows keep (the durable half is tested on Postgres). */
class SlotStore implements Slots {
  private readonly first = new Map<string, Date>();
  private readonly rows = new Map<string, { kind: string; slot: string; done: boolean }>();
  seenAt(machine: string) { return this.first.get(machine); }
  markSeen(machine: string, at: Date) { if (!this.first.has(machine)) this.first.set(machine, at); }
  has(machine: string, kind: string, slot: string) { return this.rows.has(`${machine}:${kind}:${slot}`); }
  start(s: Slot, _at?: Date) { const k = `${s.machine}:${s.kind}:${s.slot}`; if (this.rows.has(k)) return false; this.rows.set(k, { kind: s.kind, slot: s.slot, done: false }); return true; }
  finish(s: Slot, _ok: boolean, _detail?: string, _at?: Date) { const r = this.rows.get(`${s.machine}:${s.kind}:${s.slot}`); if (r) r.done = true; }
  unfinished() { return [...this.rows.values()].filter((r) => !r.done); }
}

const m = (over: Partial<Machine> = {}): Machine => ({ name: "vm-one", address: "vm-one", port: 22, user: "user", key: "vm-one-key", enabled: true, expected_fingerprint: "", security_minutes: 60, weekly_day: "mon", weekly_time: "03:00", reboot_policy: "auto", quiet_start: "03:00", quiet_end: "05:00", ...over });

/** A store whose machine was first seen at `at` (default: the Monday before the week under test). */
const seeded = (at = "2026-11-23T03:30:00Z") => { const store = new SlotStore(); store.markSeen("vm-one", new Date(at)); return store; };

test("a fresh install schedules nothing: no machine, no slot", () => {
  const store = new SlotStore();
  assert.equal(dueFor(m({ enabled: false }), new Date("2026-11-27T03:05:00Z"), "UTC", store), undefined, "a disabled machine is never due");
});

test("an hourly check is due at its slot and only once: the durable record is what stops the second poll", () => {
  const store = seeded();
  const at = new Date("2026-11-27T10:30:00Z"); // a Thursday, 10:30 UTC; not the weekly Monday 03:00
  const due = dueFor(m(), at, "UTC", store);
  assert.deepEqual(due, { machine: "vm-one", kind: "security", slot: "2026-11-27@10:00" });
  assert.equal(store.start(due!, at), true);
  assert.equal(dueFor(m(), at, "UTC", store), undefined, "a started slot is never due twice");
  assert.equal(store.start(due!, at), false, "the store refuses a second start");
});

test("a weekly pass waits for the quiet window while the hourly checks go on", () => {
  const store = seeded("2026-11-23T03:30:00Z");
  const at = new Date("2026-11-30T03:05:00Z");
  assert.deepEqual(dueFor(m(), at, "UTC", store, false), { machine: "vm-one", kind: "security", slot: "2026-11-30@03:00" });
  assert.deepEqual(dueFor(m(), at, "UTC", store, true), { machine: "vm-one", kind: "full", slot: "2026-11-30@03:00" });
  // Missed while the window was shut: still due, as the full pass, once it opens.
  assert.deepEqual(dueFor(m(), new Date("2026-11-30T12:05:00Z"), "UTC", store, true), { machine: "vm-one", kind: "full", slot: "2026-11-30@03:00" });
  // Once the pass has started, a shut window does not turn its own slot into a second, hourly check.
  assert.equal(store.start({ machine: "vm-one", kind: "full", slot: "2026-11-30@03:00" }, at), true);
  assert.equal(dueFor(m(), at, "UTC", store, false), undefined);
});

test("missed runs coalesce: hours the service was down are one run, not one per hour", () => {
  const store = seeded("2026-11-23T03:30:00Z");
  // Down from 06:00 to 11:20: the latest hourly slot is 11:00, and it is the one run.
  const due = dueFor(m(), new Date("2026-11-27T11:20:00Z"), "UTC", store);
  assert.deepEqual(due, { machine: "vm-one", kind: "security", slot: "2026-11-27@11:00" });
});

test("a weekly pass and a check in one slot are one run, as the larger (full)", () => {
  const store = seeded("2026-11-23T03:30:00Z");
  // Monday 03:00 UTC: the weekly pass and the 03:00 hourly check fall in the same slot.
  const due = dueFor(m(), new Date("2026-11-30T03:05:00Z"), "UTC", store);
  assert.deepEqual(due, { machine: "vm-one", kind: "full", slot: "2026-11-30@03:00" }, "one run, as the full patch");
  assert.equal(store.start(due!, new Date("2026-11-30T03:05:00Z")), true);
  // The next check an hour later is the hourly one, not another weekly pass.
  assert.deepEqual(dueFor(m(), new Date("2026-11-30T04:05:00Z"), "UTC", store), { machine: "vm-one", kind: "security", slot: "2026-11-30@04:00" });
  // Same hour of the *next* day is its own slot: Monday's completed full pass must not swallow Tuesday's 03:00 check.
  assert.deepEqual(dueFor(m(), new Date("2026-12-01T03:05:00Z"), "UTC", store), { machine: "vm-one", kind: "security", slot: "2026-12-01@03:00" }, "the date is part of the slot, so a week-ago full pass covers no later check");
});

test("a full pass is not due again the same week, and a check at that hour next week is not swallowed", () => {
  const store = seeded("2026-11-23T03:30:00Z");
  const monday = dueFor(m(), new Date("2026-11-30T03:05:00Z"), "UTC", store)!;
  assert.deepEqual(monday, { machine: "vm-one", kind: "full", slot: "2026-11-30@03:00" });
  store.start(monday, new Date("2026-11-30T03:05:00Z"));
  store.finish(monday, true, "done");
  // Tuesday through Sunday: hourly checks, never the Monday pass again.
  const tue = dueFor(m(), new Date("2026-12-01T09:30:00Z"), "UTC", store)!;
  assert.deepEqual(tue, { machine: "vm-one", kind: "security", slot: "2026-12-01@09:00" });
  store.start(tue, new Date("2026-12-01T09:30:00Z"));
  store.finish(tue, true, "done");
  // Next Monday: a fresh pass, because its slot key is its own date.
  const next = dueFor(m(), new Date("2026-12-07T03:05:00Z"), "UTC", store)!;
  assert.deepEqual(next, { machine: "vm-one", kind: "full", slot: "2026-12-07@03:00" });
  assert.equal(store.start(next, new Date("2026-12-07T03:05:00Z")), true);
  assert.deepEqual(store.unfinished().map((r) => `${r.kind}:${r.slot}`), ["full:2026-12-07@03:00"]);
});

test("DST skip: a due time in a skipped hour is not due until the clock reads past it", () => {
  // America/New_York springs forward at 02:00 on 2026-03-08: 02:30 never happens, so a weekly pass set for 02:30 is not due at
  // 01:59 EST — the local clock simply never reads 02:30 that day — and is due the first time it reads past it, 03:00 EDT (07:00Z).
  const store = seeded("2026-02-20T00:00:00Z");
  const week = m({ weekly_day: "sun", weekly_time: "02:30", security_minutes: 60 });
  // The previous Sunday's pass ran, so what this test measures is this week's slot, not an unfiled one from 03-01.
  const prior = dueFor(week, new Date("2026-03-01T08:00:00Z"), "America/New_York", store)!;
  assert.deepEqual(prior, { machine: "vm-one", kind: "full", slot: "2026-03-01@02:30" });
  store.start(prior, new Date("2026-03-01T08:00:00Z"));
  store.finish(prior, true, "done");
  assert.equal(dueFor(week, new Date("2026-03-08T06:59:00Z"), "America/New_York", store)?.kind, "security", "01:59 EST is before the skipped minute: only the hourly check is due");
  // 07:00Z is the first real instant whose clock reads past 02:30 (03:00 EDT): the weekly pass is due there, once, under its own key.
  const due = dueFor(week, new Date("2026-03-08T07:00:00Z"), "America/New_York", store);
  assert.deepEqual(due, { machine: "vm-one", kind: "full", slot: "2026-03-08@02:30" }, "the first real clock past the skipped time runs the pass once");
});

test("DST repeat: a run whose wall time happens twice runs once, on the first occurrence", () => {
  // America/New_York falls back at 02:00 on 2026-11-01: 01:00 happens twice (05:00Z EDT and 06:00Z EST). The slot's key is its
  // wall-clock spelling, so both passes are one key: a slot inside the repeated hour can run only once.
  const store = seeded("2026-10-20T00:00:00Z");
  const first = dueFor(m({ weekly_day: "sun", weekly_time: "01:00" }), new Date("2026-11-01T05:30:00Z"), "America/New_York", store)!;
  assert.equal(first.kind, "full");
  store.start(first, new Date("2026-11-01T05:30:00Z"));
  assert.equal(dueFor(m({ weekly_day: "sun", weekly_time: "01:00" }), new Date("2026-11-01T06:30:00Z"), "America/New_York", store), undefined, "the second pass is the same slot");
});

test("DST fall-back: a weekly pass is not accepted early because 24 hours earlier is still the same local date", () => {
  // America/New_York's fall-back Sunday 2026-11-01 is 25 hours long. At 23:30 local (04:30Z EST) a weekly 23:45 pass has not
  // arrived; subtracting 86_400_000 would land on Sunday 00:30 and accept it as an overdue pass, consuming the 23:45 slot at 23:30.
  const store = seeded("2026-10-20T00:00:00Z");
  // Last week's pass ran, so this test measures this Sunday's slot rather than an unfiled one from 10-25.
  const prior = dueFor(m({ weekly_day: "sun", weekly_time: "23:45" }), new Date("2026-10-26T03:50:00Z"), "America/New_York", store)!;
  assert.deepEqual(prior, { machine: "vm-one", kind: "full", slot: "2026-10-25@23:45" });
  store.start(prior, new Date("2026-10-26T03:50:00Z"));
  store.finish(prior, true, "done");
  const at = new Date("2026-11-02T04:30:00Z");
  assert.deepEqual(localParts(at, "America/New_York"), { date: "2026-11-01", weekday: 0, minutes: 23 * 60 + 30 });
  const early = dueFor(m({ weekly_day: "sun", weekly_time: "23:45", security_minutes: 60 }), at, "America/New_York", store)!;
  assert.deepEqual(early, { machine: "vm-one", kind: "security", slot: "2026-11-01@23:00" }, "only the hourly check is due; the 23:45 weekly pass is not");
  // The same instant is past a 23:00 pass: it is due once, as the larger full run of the shared slot.
  const weekly = dueFor(m({ weekly_day: "sun", weekly_time: "23:00", security_minutes: 60 }), at, "America/New_York", store)!;
  assert.deepEqual(weekly, { machine: "vm-one", kind: "full", slot: "2026-11-01@23:00" });
  store.start(weekly, at);
  assert.equal(dueFor(m({ weekly_day: "sun", weekly_time: "23:00", security_minutes: 60 }), at, "America/New_York", store), undefined, "the 23:00 slot runs once");
});

test("a due time is the owner's wall clock: the same instant is a different slot in another zone", () => {
  const at = new Date("2026-11-27T22:30:00Z");
  const utc = seeded(), dubai = seeded();
  assert.equal(dueFor(m(), at, "UTC", utc)!.slot, "2026-11-27@22:00");
  // 22:30 UTC is 02:30 in Dubai the next day.
  assert.equal(dueFor(m(), at, "Asia/Dubai", dubai)!.slot, "2026-11-28@02:00");
});

test("a machine added mid-week is not overdue for a pass from before it was listed, and its first slot is one interval after the first tick that saw it", () => {
  // A machine added on Wednesday has no Monday pass to catch up. markSeen is what main.ts's tick does on the first minute it runs.
  const mid = seeded("2026-11-25T09:00:00Z");
  assert.equal(dueFor(m(), new Date("2026-11-27T10:30:00Z"), "UTC", mid)?.kind, "security", "the check, never a retroactive weekly pass");
  const added = new Date("2026-11-27T10:00:30Z"); // a Thursday, just after 10:00
  const store = seeded("2026-11-27T10:00:30Z");
  assert.equal(dueFor(m(), added, "UTC", store), undefined, "nothing is due at the moment it is added");
  assert.deepEqual(dueFor(m(), new Date("2026-11-27T12:00:20Z"), "UTC", store), { machine: "vm-one", kind: "security", slot: "2026-11-27@12:00" });
});
