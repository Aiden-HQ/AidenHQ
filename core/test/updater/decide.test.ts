// The updater's pure decisions: one row per transition of the plan's state table, the resume table, the release choice,
// the dump rule, preflight and the night window.
import { describe, expect, test } from "bun:test";
import { chooseRelease, compareCore, dumpDue, inNightWindow, next, preflight, resumeAction, settled, type StepResult, type UpdaterState } from "../../src/updater/index.ts";
import { manifest, state } from "./world.ts";

const ok: StepResult = { ok: true };
const fail: StepResult = { ok: false, why: "boom" };
const after = (s: UpdaterState, r: StepResult) => next(s, r).phase;

describe("next: the state table", () => {
  test("each phase's success moves to the next", () => {
    expect(after(state("verified"), ok)).toBe("preflight");
    expect(next(state("preflight"), { ok: true, dumpDue: true })).toMatchObject({ phase: "pulled", dumpDue: true });
    expect(next(state("preflight"), { ok: true, dumpDue: false })).toMatchObject({ phase: "pulled", dumpDue: false });
    expect(after(state("pulled"), ok)).toBe("stopped");
    expect(after(state("stopped", { dumpDue: true }), ok)).toBe("dumped");
    expect(after(state("stopped", { dumpDue: false }), ok)).toBe("migrated");
    expect(next(state("dumped"), ok)).toMatchObject({ phase: "migrated", dumped: true });
    expect(after(state("migrated"), ok)).toBe("started");
    expect(after(state("started"), ok)).toBe("prepared");
    expect(after(state("prepared"), ok)).toBe("reopening");
    expect(next(state("reopening"), ok)).toMatchObject({ phase: "good", settled: false });
    expect(next(state("good"), ok)).toMatchObject({ phase: "good", settled: true });
    expect(after(state("rollback", { why: "prepared: x" }), ok)).toBe("restored");
    expect(next(state("restored", { why: "prepared: x" }), ok)).toMatchObject({ phase: "failed", why: "prepared: x" });
    expect(next(state("reverting", { why: "stopped: x" }), ok)).toMatchObject({ phase: "failed", why: "stopped: x" });
  });

  test("each phase's failure goes where the table says", () => {
    const rows = [
      ["verified", "failed"], ["preflight", "failed"], ["pulled", "failed"],
      ["stopped", "reverting"], ["dumped", "reverting"], ["migrated", "reverting"],
      ["started", "rollback"], ["prepared", "rollback"], ["reopening", "failed_forward"],
      ["rollback", "failed_hard"], ["restored", "failed_hard"], ["reverting", "failed_hard"],
    ] as const;
    for (const [from, to] of rows) expect([from, after(state(from), fail)]).toEqual([from, to]);
    expect(next(state("rollback"), fail)).toMatchObject({ phase: "failed_hard", last: "rollback" });
    expect(next(state("pulled"), fail)).toMatchObject({ phase: "failed", last: "pulled" });
  });

  test("the first failure's reason is kept, and a later one is added to it", () => {
    const s = next(state("prepared"), { ok: false, why: "not prepared in 180 s" });
    expect(s).toMatchObject({ phase: "rollback", why: "prepared: not prepared in 180 s" });
    expect(next(s, { ok: false, why: "restore failed" })).toMatchObject({ phase: "failed_hard", why: "prepared: not prepared in 180 s; then rollback failed: restore failed" });
  });

  test("a force run never rolls back: its kernel opened from its existing reopen row", () => {
    expect(after(state("started", { force: true }), fail)).toBe("failed");
    expect(after(state("prepared", { force: true }), fail)).toBe("failed");
    expect(after(state("reopening", { force: true }), fail)).toBe("failed_forward");
  });

  test("a self-update keeps the phase and marks the run replaced", () => {
    expect(next(state("verified"), { ok: true, restart: true })).toMatchObject({ phase: "verified", replaced: true });
  });

  test("settled states change no more", () => {
    for (const p of ["failed", "failed_forward", "failed_hard"] as const) {
      expect(settled(state(p))).toBe(true);
      expect(next(state(p), ok)).toEqual(state(p));
    }
    expect(settled(state("good"))).toBe(false);
    expect(next(state("good"), fail)).toEqual(state("good"));
    expect(settled(next(state("good"), ok))).toBe(true);
  });
});

describe("resumeAction: from the recorded phase only", () => {
  test("the resume table", () => {
    for (const p of ["verified", "preflight", "pulled", "started", "prepared", "reopening", "rollback", "restored", "reverting"] as const) expect(resumeAction(state(p), 0)).toBe(p);
    expect(resumeAction(state("good"), 19)).toBe("reopening");
    expect(resumeAction(state("stopped"), 19)).toBe("reverting");
    expect(resumeAction(state("dumped"), 19)).toBe("reverting");
    expect(resumeAction(state("migrated"), 19)).toBe("started");
    expect(resumeAction(state("migrated", { dumpDue: false }), 17)).toBe("migrated");
    expect(resumeAction(state("migrated"), 17)).toBe("reverting");
  });
});

describe("chooseRelease", () => {
  const r = (release: string, o: Parameters<typeof manifest>[0] = {}) => manifest({ release, ...o });
  test("the newest graduated release newer than the running one", () => {
    expect(chooseRelease([r("core-2026.12.13"), r("core-2026.12.27"), r("core-2026.12.20")], { release: "core-2026.12.13" })).toMatchObject({ release: "core-2026.12.27" });
    expect(chooseRelease([r("core-2026.12.13")], { release: "core-2026.12.13" })).toBeNull();
  });
  test("min_from: the newest release whose checkpoint the host has reached, then on from there", () => {
    const list = [r("core-2026.12.20"), r("core-2026.12.27", { min_from: "core-2026.12.20" }), r("core-2027.1.3", { min_from: "core-2026.12.27" })];
    expect(chooseRelease(list, { release: "core-2026.12.13" })).toMatchObject({ release: "core-2026.12.20" });
    expect(chooseRelease(list, { release: "core-2026.12.20" })).toMatchObject({ release: "core-2026.12.27" });
    expect(chooseRelease(list, { release: "core-2026.12.27" })).toMatchObject({ release: "core-2027.1.3" });
  });
  test("a manual release is reported, never chosen to run", () => {
    expect(chooseRelease([r("core-2026.12.20"), r("core-2026.12.27", { upgrade: "manual" })], { release: "core-2026.12.13" })).toEqual({ manual: r("core-2026.12.27", { upgrade: "manual" }) });
  });
  test("compareCore orders part by part as numbers", () => {
    expect(compareCore("core-2026.12.20", "core-2026.12.20.1")).toBe(-1);
    expect(compareCore("core-2026.12.20.10", "core-2026.12.20.9")).toBe(1);
    expect(compareCore("core-2026.12.20", "core-2026.12.20")).toBe(0);
  });
});

describe("dumpDue, preflight, night", () => {
  test("a dump is due only when the target packages a migration the database lacks", () => {
    expect(dumpDue(manifest({ schema: 19 }), 17)).toBe(true);
    expect(dumpDue(manifest({ schema: 17 }), 17)).toBe(false);
  });

  test("preflight refuses one byte short, naming the numbers", () => {
    // images 2e9 + dump ceil(1.3 * 1e9) + reserve max(15e9, 10% of 400e9 = 40e9)
    const need = 2e9 + 1.3e9 + 40e9;
    expect(preflight({ free: need, total: 400e9, missingImages: 2e9, dbBytes: 1e9, dumpDue: true })).toEqual({ ok: true });
    const r = preflight({ free: need - 1, total: 400e9, missingImages: 2e9, dbBytes: 1e9, dumpDue: true });
    expect(r.ok).toBe(false);
    if (!r.ok) for (const n of [need - 1, need, 2e9, 1.3e9, 40e9]) expect(r.why).toContain(String(n));
    expect(preflight({ free: 17e9, total: 100e9, missingImages: 2e9, dbBytes: 1e12, dumpDue: false })).toEqual({ ok: true });
  });

  test("the night is 02:00-05:00 in the owner's zone", () => {
    expect(inNightWindow(new Date("2026-12-06T21:59:00Z"), "Asia/Dubai")).toBe(false);
    expect(inNightWindow(new Date("2026-12-06T22:00:00Z"), "Asia/Dubai")).toBe(true);
    expect(inNightWindow(new Date("2026-12-07T00:59:00Z"), "Asia/Dubai")).toBe(true);
    expect(inNightWindow(new Date("2026-12-07T01:00:00Z"), "Asia/Dubai")).toBe(false);
    expect(inNightWindow(new Date("2026-12-07T02:30:00Z"), "Not/AZone")).toBe(true);
  });
});
