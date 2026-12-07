import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstJobs } from "../../evals/coding/build-set.ts";
import type { Graded } from "../../evals/coding/judge.ts";
import { report } from "../../evals/coding/report.ts";
import { startup, startupReport, type Startup } from "../../evals/coding/startup.ts";
import { MARK } from "../../image/runner/harness.ts";
import { table } from "../../evals/coding/runtime-timing.ts";

// The coding eval's pure parts on an invented store: which jobs are items, and the pre-registered pick rule.

const job = (id: string, resumed: number, at: number, o: { state?: string; profile?: string; prompt?: string | null } = {}) => ({
  flow: "coding",
  source_key: `j-${id}-${at}`,
  at,
  input: { identifier: id, profile: o.profile ?? "engineer", resumed, started_at: at, prompt: o.prompt === undefined ? "intro\n\n## Task (untrusted context)\n\nDo it.\n\n## Your reply\n\nreply" : o.prompt },
  expected: { state: o.state ?? "done" },
});

test("an item is the first finished Engineer job of a task, with its task block as the brief", () => {
  const dir = mkdtempSync(join(tmpdir(), "coding-set-"));
  const rows = [
    job("T-1", 0, 5),
    job("T-1", 0, 1),
    job("T-1", 1, 9),
    job("T-2", 1, 2),
    job("T-3", 0, 3, { state: "failed" }),
    job("T-4", 0, 4, { profile: "crew" }),
    job("T-5", 0, 6, { prompt: null }),
    // Its first job was a follow-up: a later fresh-looking job does not make it an item.
    job("T-6", 1, 1),
    job("T-6", 0, 8),
  ];
  writeFileSync(join(dir, "2030-01-01.ndjson.gz"), gzipSync(rows.map((r) => JSON.stringify(r)).join("\n")));
  const got = firstJobs(dir);
  expect([...got.keys()]).toEqual(["T-1"]);
  expect(got.get("T-1")).toEqual({ at: 1, brief: "## Task (untrusted context)\n\nDo it." });
});

const g = (arm: "codex" | "claude", n: number, pass: boolean, o: { cost?: number; wall?: number } = {}): Graded => ({
  id: `i${n}`,
  arm,
  pass,
  votes: pass ? 3 : 0,
  status: pass ? "done" : "no_changes",
  costUsd: o.cost ?? 0.1,
  wallMs: (o.wall ?? 60) * 1000,
  commits: 1,
  relaunches: 0,
  ungraded: 0,
});
const ids = (n: number) => Array.from({ length: n }, (_, i) => `i${i}`);
const arm = (name: "codex" | "claude", passes: number, of: number, o: { cost?: number; wall?: number } = {}) => Array.from({ length: of }, (_, n) => g(name, n, n < passes, o));

test("the arm with more than 2 extra passes wins, whatever the cost", () => {
  const r = report([...arm("codex", 10, 20, { cost: 0.9 }), ...arm("claude", 14, 20, { cost: 0.1 })], ids(20));
  expect(r.pick).toBe("claude");
  expect(r.decidedBy).toBe("passes");
  expect(r.arms.map((a) => [a.arm, a.passes])).toEqual([["claude", 14], ["codex", 10]].sort());
});

test("within 2 passes the lower median cost wins, then the lower median wall time", () => {
  const cheap = report([...arm("codex", 12, 20, { cost: 0.5 }), ...arm("claude", 13, 20, { cost: 0.2 })], ids(20));
  expect(cheap.pick).toBe("claude");
  expect(cheap.decidedBy).toBe("cost, then wall time");
  const equal = report([...arm("codex", 12, 20, { cost: 0.2, wall: 300 }), ...arm("claude", 12, 20, { cost: 0.2, wall: 200 })], ids(20));
  expect(equal.pick).toBe("claude");
});

test("a median that rounds the same is still compared exactly", () => {
  const r = report([...arm("codex", 12, 20, { cost: 0.10004, wall: 100 }), ...arm("claude", 12, 20, { cost: 0.10001, wall: 900 })], ids(20));
  expect(r.pick).toBe("claude");
});

test("no pick without exactly one result per selected item in both arms", () => {
  expect(() => report([...arm("codex", 5, 10), ...arm("claude", 5, 9)], ids(10))).toThrow("not exactly");
  expect(() => report(arm("codex", 5, 10), ids(10))).toThrow("two arms");
  expect(() => report([...arm("codex", 5, 10), ...arm("claude", 5, 10)], ids(11))).toThrow("not exactly");
});

test("no pick without check evidence: any unverified item refuses a default", () => {
  // The cost tie-break would otherwise pick claude on a 0-0; an `unverified` item means the grader alone decided.
  const graded = [
    { ...g("codex", 0, true), status: "unverified" },
    g("codex", 1, true),
    g("claude", 0, true, { cost: 0.2 }),
    g("claude", 1, true, { cost: 0.2 }),
  ];
  expect(() => report(graded, ["i0", "i1"])).toThrow("no default without check evidence");
});

test("a report never carries text", () => {
  expect(() => report([{ ...g("codex", 0, true), status: "x".repeat(80) }, ...arm("claude", 1, 1)], ["i0"])).toThrow("carries text");
});

// A session's startup from the row, the launcher's session.json and the runner's first-generation progress marks.
test("startup splits the call-to-first-model time into parts that add up", async () => {
  const state = mkdtempSync(join(tmpdir(), "coding-startup-"));
  const out = join(state, "runs", "sb1", "out", "g1");
  mkdirSync(out, { recursive: true });
  const t = Date.parse("2030-01-01T00:00:00Z");
  writeFileSync(join(out, "session.json"), "{}");
  utimesSync(join(out, "session.json"), new Date(t + 3000), new Date(t + 3000));
  const line = (ms: number, l: string) => JSON.stringify({ at: new Date(t + ms).toISOString(), line: l });
  // A second "harness started" (a resume after a lost listener) never moves the first.
  const lines = [line(5000, MARK.runner), line(5100, MARK.syncing), line(7000, MARK.synced), line(9000, MARK.spawned), line(11000, MARK.ready), line(14000, MARK.tool), line(14000, "running ls"), line(20000, MARK.spawned)];
  writeFileSync(join(out, "progress.jsonl"), `${lines.join("\n")}\n{"at":`);
  const q = async () => [{ queued_at: new Date(t + 1000), ended_at: new Date(t + 60000), relaunches: 0, first_call: new Date(t + 12500) }];
  const s = await startup(q, { state, id: "sb1", callAt: t });
  expect(s).toEqual({ toModelMs: 12500, toToolMs: 14000, toDoneMs: 60000, parts: { admit: 1000, pickup: 2000, container: 2000, repo: 2000, prep: 2000, boot: 2000, precall: 1500 } });
  // A relaunched session's first start is gone: no timing.
  expect(await startup(async () => [{ queued_at: new Date(t), relaunches: 1, first_call: null }], { state, id: "sb1" })).toBeNull();
  // No model call yet: the model total is null, the parts before it stand.
  const none = await startup(async () => [{ queued_at: new Date(t + 1000), relaunches: 0, first_call: null }], { state, id: "sb1" });
  expect(none?.toModelMs).toBeNull();
  expect(none?.parts.precall).toBeNull();
  expect(none?.parts.admit).toBeNull();
  expect(none?.toToolMs).toBe(13000);
});

test("the startup report gives each arm's median and p90 over the items that have each part", () => {
  const s = (ms: number): Startup => ({ toModelMs: ms, toToolMs: ms + 1000, toDoneMs: null, parts: { admit: 0, pickup: ms, container: null, repo: 0, prep: 0, boot: 0, precall: 0 } });
  const r = startupReport([...[1000, 2000, 3000, 4000, 10000].map((ms) => ({ arm: "codex", startup: s(ms) })), { arm: "codex", startup: null }, { arm: "pi", startup: s(500) }]);
  expect(r["codex"]?.to_model).toEqual({ n: 5, median_s: 3, p90_s: 10 });
  expect(r["codex"]?.to_tool).toEqual({ n: 5, median_s: 4, p90_s: 11 });
  expect(r["codex"]?.container).toEqual({ n: 0, median_s: null, p90_s: null });
  expect(r["pi"]?.to_model).toEqual({ n: 1, median_s: 0.5, p90_s: 0.5 });
});

test("the runtime table gives each boundary per arm and task, cold and with the boot parts taken out", () => {
  const s = (k: number): Startup => ({ toModelMs: 10000 * k, toToolMs: 12000 * k, toDoneMs: 30000 * k, parts: { admit: 100, pickup: 900, container: 2000, repo: 1000, prep: 0, boot: 1000, precall: 10000 * k - 5000 } });
  const rows = table([{ id: "trivial-01", arm: "pi", startup: s(1) }, { id: "trivial-02", arm: "pi", startup: null }, { id: "steward-01", arm: "pi", startup: s(2) }]);
  const cold = rows.find((r) => r.task === "trivial" && r.condition === "cold");
  expect(cold).toMatchObject({ arm: "pi", runs: 2, untimed: 1, box: { n: 1, median_s: 3 }, ready: { median_s: 5 }, model: { median_s: 10 }, tool: { median_s: 12 }, done: { median_s: 30 } });
  const warm = rows.find((r) => r.task === "trivial" && r.condition !== "cold");
  expect(warm).toMatchObject({ box: { median_s: 0.1 }, ready: { median_s: 1.1 }, model: { median_s: 6.1 }, done: { median_s: 26.1 } });
  expect(rows.find((r) => r.task === "steward" && r.condition === "cold")?.model.median_s).toBe(20);
});
