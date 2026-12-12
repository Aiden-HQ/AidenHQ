// The updater's pure decisions: one row per transition of the plan's state table, the resume table, the release choice,
// the dump rule, preflight and the night window.
import { describe, expect, test } from "bun:test";
import { NIGHT_RETRIES, chooseRelease, compareCore, dumpDue, next, night, preflight, resumeAction, settled, type StepResult, type UpdaterState } from "../../src/updater/index.ts";
import { manifest, state } from "./world.ts";

const ok: StepResult = { ok: true };
const fail: StepResult = { ok: false, why: "boom" };
const after = (s: UpdaterState, r: StepResult) => next(s, r).phase;

describe("next: the state table", () => {
  test("a running release drains after the pull, a fresh install does not, and the drain always goes on to the stop", () => {
    expect(after(state("pulled"), ok)).toBe("draining");
    expect(after(state("pulled", { from: null }), ok)).toBe("stopped");
    expect(after(state("draining"), ok)).toBe("stopped");
    expect(after(state("draining"), fail)).toBe("stopped");
  });
});

describe("resumeAction: from the recorded phase only", () => {
  test("the resume table", () => {
    for (const p of ["verified", "preflight", "pulled", "draining", "started", "prepared", "reopening", "rollback", "restored", "reverting"] as const) expect(resumeAction(state(p), 0)).toBe(p);
    expect(resumeAction(state("good"), 19)).toBe("reopening");
    // Nothing migrated yet: the stop and the dump run again, forward.
    expect(resumeAction(state("stopped"), 19)).toBe("stopped");
    expect(resumeAction(state("dumped"), 19)).toBe("dumped");
    expect(resumeAction(state("migrated"), 19)).toBe("started");
    expect(resumeAction(state("migrated", { dumpDue: false }), 17)).toBe("migrated");
    // Killed before the migration committed: it runs again.
    expect(resumeAction(state("migrated"), 17)).toBe("migrated");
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
  test("a dump is due whenever the target's ledger count differs, a squash's fewer rows included", () => {
    const m = (schema: number) => ({ schema }) as Parameters<typeof dumpDue>[0];
    expect(dumpDue(m(48), 47)).toBe(true);
    expect(dumpDue(m(3), 48)).toBe(true);
    expect(dumpDue(m(48), 48)).toBe(false);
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

  test("the night is due 02:00-05:00 in the owner's zone with auto-update on, and a release failed here only once its pull-only retry is due", () => {
    const at = (iso: string) => new Date(iso);
    const base: Parameters<typeof night>[0] = { auto: true, timezone: "Asia/Dubai", now: at("2026-12-06T23:30:00Z"), available: "core-2026.12.20", failed: null, retry: null };
    const retry = (attempts: number, after: string) => ({ release: "core-2026.12.20", attempts, after });
    const rows: [Partial<typeof base>, boolean, string][] = [
      [{}, true, "the night window is open"],
      [{ auto: false }, false, "automatic updates are off"],
      [{ now: at("2026-12-07T01:00:00Z") }, false, "waiting for the night window"],
      [{ timezone: "Not/AZone" }, false, "waiting for the night window"],
      [{ timezone: "Not/AZone", now: at("2026-12-07T04:59:00Z") }, true, "the night window is open"],
      [{ failed: "core-2026.12.20" }, false, "core-2026.12.20 waits for Update now: its last attempt here failed"],
      [{ failed: "core-2026.12.20", retry: retry(1, "2026-12-07T00:00:00Z") }, false, "waiting for the retry backoff"],
      [{ failed: "core-2026.12.20", retry: retry(NIGHT_RETRIES, "2026-12-06T00:00:00Z") }, false, `core-2026.12.20 failed at the image pull ${NIGHT_RETRIES} times: waiting for Update now`],
      [{ failed: "core-2026.12.20", retry: retry(1, "2026-12-06T00:00:00Z") }, true, "the night window is open"],
      [{ failed: "core-2026.12.13" }, true, "the night window is open"],
    ];
    for (const [o, due, why] of rows) expect(night({ ...base, ...o })).toEqual({ due, why, window: { from: 2, to: 5 }, timezone: o.timezone ?? "Asia/Dubai" });
  });
});
