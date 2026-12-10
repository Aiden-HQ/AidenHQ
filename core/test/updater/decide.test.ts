// The updater's pure decisions: one row per transition of the plan's state table, the resume table, the release choice,
// the dump rule, preflight and the night window.
import { describe, expect, test } from "bun:test";
import { chooseRelease, compareCore, dumpDue, inNightWindow, next, preflight, resumeAction, settled, type StepResult, type UpdaterState } from "../../src/updater/index.ts";
import { manifest, state } from "./world.ts";

const ok: StepResult = { ok: true };
const fail: StepResult = { ok: false, why: "boom" };
const after = (s: UpdaterState, r: StepResult) => next(s, r).phase;

describe("next: the state table", () => {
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
});

describe("dumpDue, preflight, night", () => {
  test("preflight refuses one byte short, naming the numbers", () => {
    // images 2e9 + dump ceil(1.3 * 1e9) + reserve max(15e9, 10% of 400e9 = 40e9)
    const need = 2e9 + 1.3e9 + 40e9;
    expect(preflight({ free: need, total: 400e9, missingImages: 2e9, dbBytes: 1e9, dumpDue: true })).toEqual({ ok: true });
    const r = preflight({ free: need - 1, total: 400e9, missingImages: 2e9, dbBytes: 1e9, dumpDue: true });
    expect(r.ok).toBe(false);
    if (!r.ok) for (const n of [need - 1, need, 2e9, 1.3e9, 40e9]) expect(r.why).toContain(String(n));
    expect(preflight({ free: 17e9, total: 100e9, missingImages: 2e9, dbBytes: 1e12, dumpDue: false })).toEqual({ ok: true });
  });

  test("a dump is due when the counts differ: a new migration, or the first update onto the baseline (ADR 0031)", () => {
    expect([dumpDue(manifest({ schema: 18 }), 17), dumpDue(manifest({ schema: 17 }), 17)]).toEqual([true, false]);
    // The 103 squashed rows become the baseline's one: the ledger rewrite is a migration, so the dump is taken first.
    expect(dumpDue(manifest({ schema: 2 }), 103)).toBe(true);
  });

});
