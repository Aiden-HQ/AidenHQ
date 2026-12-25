// What a checked slot comes to and what a pending reboot is owed: the decisions of `due`, as tables over what was read.
import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import type { Machine } from "../service/src/config.ts";
import { afterCheck, afterPending } from "../src/due.ts";

const m = (over: Partial<Machine> = {}): Machine => ({ name: "vm-one", address: "vm-one", port: 22, user: "user", key: "vm-one-key", enabled: true, expected_fingerprint: "", security_minutes: 60, weekly_day: "mon", weekly_time: "03:00", reboot_policy: "auto", quiet_start: "03:00", quiet_end: "05:00", ...over });
const PIN = "SHA256:" + "A".repeat(43);
const security = { machine: "vm-one", kind: "security" as const, slot: "2026-11-27@10:00" };
const full = { ...security, kind: "full" as const };
const checked = (over: Record<string, unknown> = {}) => ({ ok: true, row: { state: "ok" }, fingerprint: PIN, readout: { unattended_upgrades: false }, plan: { security: { count: 2, hash: "h" }, full: { count: 3, hash: "f" } }, ...over });

const CHECKS: { name: string; slot: typeof security | typeof full; r: Record<string, unknown>; inWin: boolean; prior?: unknown; end: Record<string, unknown>; note?: RegExp }[] = [
  { name: "a patch to make, with the host key, is offered as the exact run", slot: security, r: checked(), inWin: true, end: { end: "offer", item: { action: "maintenance_run", machine: "vm-one", run: { machine: "vm-one", action: "patch", mode: "security", hash: "h", fingerprint: PIN, slot: "security|2026-11-27@10:00" }, count: 2 } } },
  { name: "a full pass offers the full set's hash", slot: full, r: checked(), inWin: true, end: { end: "offer", item: { action: "maintenance_run", machine: "vm-one", run: { machine: "vm-one", action: "patch", mode: "full", hash: "f", fingerprint: PIN, slot: "full|2026-11-27@10:00" }, count: 3 } } },
  { name: "nothing to install finishes the slot", slot: security, r: checked({ plan: { security: { count: 0 } } }), inWin: true, end: { end: "finish", ok: true, detail: "checked: nothing to install" } },
  { name: "a host that patches itself is left to", slot: security, r: checked({ readout: { unattended_upgrades: true } }), inWin: true, end: { end: "finish", ok: true, detail: "checked: unattended-upgrades patches this host" } },
  { name: "a security slot checked with the window shut waits for it", slot: security, r: checked(), inWin: false, end: { end: "wait" } },
  { name: "a full slot checked with the window shut waits for it too", slot: full, r: checked(), inWin: false, end: { end: "wait" } },
  { name: "a host with no key to bind a run to finishes the slot failed", slot: security, r: checked({ fingerprint: undefined }), inWin: true, end: { end: "finish", ok: false, detail: "checked: the host presented no key to bind a run to" } },
  { name: "a failed weekly check is tried again, and a new failure is told", slot: full, r: { ok: false, row: { state: "unreachable" }, detail: "timed out" }, inWin: true, prior: "ok", end: { end: "release" }, note: /vm-one: the scheduled check failed \(unreachable\): timed out/ },
  { name: "a failed hourly check finishes its slot, and a failure already told is not told again", slot: security, r: { ok: false, row: { state: "unreachable" }, detail: "timed out" }, inWin: true, prior: "unreachable", end: { end: "finish", ok: false, detail: "check failed: unreachable" } },
];
for (const c of CHECKS) {
  test(`afterCheck: ${c.name}`, () => {
    const got = afterCheck(m(), c.slot, c.r, c.inWin, c.prior);
    assert.deepEqual(got.end, c.end);
    if (c.note) assert.match(got.note ?? "", c.note);
    else assert.equal(got.note, undefined);
  });
}

const NOW = new Date("2026-11-27T04:00:00Z");
const pending = (over: Record<string, unknown> = {}) => ({ pending: "p".repeat(64), fingerprint: null, noted_at: new Date("2026-11-27T03:00:00Z"), offered: false, ...over });
const PENDING: { name: string; machine?: Partial<Machine>; p: ReturnType<typeof pending>; known?: string | null; want: unknown }[] = [
  { name: "one noted over 12 hours ago is retired and reported once", p: pending({ noted_at: new Date("2026-11-26T15:00:00Z") }), want: { drop: expect.stringContaining("older than 12 hours") } },
  { name: "one noted over 12 hours ago that was already offered is left alone", p: pending({ noted_at: new Date("2026-11-26T15:00:00Z"), offered: true }), want: undefined },
  { name: "a machine that asks first tells the owner once", machine: { reboot_policy: "ask" }, p: pending(), want: { ask: expect.stringContaining("asks before it reboots") } },
  { name: "a machine that asks first, once told, is left alone", machine: { reboot_policy: "ask" }, p: pending({ offered: true }), want: undefined },
  { name: "an unoffered one in the open window is offered, bound to the key the last check saw", p: pending(), known: PIN, want: { offer: { action: "maintenance_run", machine: "vm-one", run: { machine: "vm-one", action: "reboot", pending_id: "p".repeat(64), fingerprint: PIN } } } },
  { name: "its own key comes ahead of the last check's", p: pending({ fingerprint: "SHA256:own" }), known: PIN, want: { offer: expect.objectContaining({ run: expect.objectContaining({ fingerprint: "SHA256:own" }) }) } },
  { name: "with no key to bind to it waits", p: pending(), known: null, want: undefined },
  { name: "with the window shut it waits", machine: { quiet_start: "10:00", quiet_end: "11:00" }, p: pending(), known: PIN, want: undefined },
  { name: "one already offered is not offered again", p: pending({ offered: true }), known: PIN, want: undefined },
];
for (const c of PENDING) {
  test(`afterPending: ${c.name}`, () => {
    expect(afterPending(m(c.machine), c.p, NOW, "UTC", c.known ?? null)).toEqual(c.want as never);
  });
}
