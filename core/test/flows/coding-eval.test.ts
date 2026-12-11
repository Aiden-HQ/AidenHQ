import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstJobs } from "../../evals/coding/build-set.ts";
import type { Graded } from "../../evals/coding/judge.ts";
import { report } from "../../evals/coding/report.ts";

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

const bad = (o: object) => ({ ...g("codex", 0, true), ...o });
const rows: { title: string; graded: Graded[]; ids: string[]; pick?: "codex" | "claude"; decidedBy?: string; arms?: [string, number][]; throws?: string }[] = [
  { title: "the arm with more than 2 extra passes wins, whatever the cost", graded: [...arm("codex", 10, 20, { cost: 0.9 }), ...arm("claude", 14, 20, { cost: 0.1 })], ids: ids(20), pick: "claude", decidedBy: "passes", arms: [["claude", 14], ["codex", 10]] },
  { title: "within 2 passes the lower median cost wins", graded: [...arm("codex", 12, 20, { cost: 0.5 }), ...arm("claude", 13, 20, { cost: 0.2 })], ids: ids(20), pick: "claude", decidedBy: "cost, then wall time" },
  { title: "at equal cost the lower median wall time wins", graded: [...arm("codex", 12, 20, { cost: 0.2, wall: 300 }), ...arm("claude", 12, 20, { cost: 0.2, wall: 200 })], ids: ids(20), pick: "claude" },
  { title: "a median that rounds the same is still compared exactly", graded: [...arm("codex", 12, 20, { cost: 0.10004, wall: 100 }), ...arm("claude", 12, 20, { cost: 0.10001, wall: 900 })], ids: ids(20), pick: "claude" },
  { title: "no pick when an arm lacks a result for a selected item", graded: [...arm("codex", 5, 10), ...arm("claude", 5, 9)], ids: ids(10), throws: "not exactly" },
  { title: "no pick with one arm only", graded: arm("codex", 5, 10), ids: ids(10), throws: "two arms" },
  { title: "no pick when the selected items differ from the graded ones", graded: [...arm("codex", 5, 10), ...arm("claude", 5, 10)], ids: ids(11), throws: "not exactly" },
  // The cost tie-break would otherwise pick claude on a 0-0; an `unverified` item means the grader alone decided.
  { title: "no pick without check evidence: any unverified item refuses a default", graded: [bad({ status: "unverified" }), g("codex", 1, true), g("claude", 0, true, { cost: 0.2 }), g("claude", 1, true, { cost: 0.2 })], ids: ["i0", "i1"], throws: "no default without check evidence" },
  { title: "a report never carries text", graded: [bad({ status: "x".repeat(80) }), ...arm("claude", 1, 1)], ids: ["i0"], throws: "carries text" },
];
test.each(rows)("$title", ({ graded, ids: selected, pick, decidedBy, arms, throws }) => {
  if (throws) return void expect(() => report(graded, selected)).toThrow(throws);
  const r = report(graded, selected);
  expect(r.pick).toBe(pick);
  if (decidedBy) expect(r.decidedBy).toBe(decidedBy);
  if (arms) expect(r.arms.map((a) => [a.arm, a.passes])).toEqual(arms);
});
