import type { ShellCounts } from "./tape.ts";
import type { AidenScore, IntakeScore } from "./score.ts";

// The eval report: counts, rates, coverage, model ids and prompt revs, never text. It is what leaves the Mac (the
// instance repo's baselines), so `textFree` checks it before it is written or printed.

export type Report = {
  workload: string;
  window: { from: string; to: string; days: number };
  model: string;
  effort: string;
  prompts: Record<string, string>;
  // `--judge`: the pairwise judge in place of the checker role.
  judge?: { model: string; effort: string };
  coverage: { eligible: number; covered: number; rate: number; /** Without the cases whose agent read something the tape never recorded. */ covered_strict: number; rate_strict: number; uncovered: Record<string, number>; unmapped: Record<string, number>; tape_miss: number; /** Replays whose attempt failed or never settled: uncovered, never judged. */ failed: number; /** Aiden: runs without a valid verdict (uncovered); Intake: items without one (scored as misses). */ unscored: number };
  cost: { calls_per_case: number; usd_per_case: number; cached_share: number; fix_share: number; failed: number };
  baseline: { calls_per_case: number; usd_per_case: number; cached_share: number };
  score: IntakeScore | AidenScore;
  // `--runtime codex`: the shell's lines and outside reads by how each was answered (tape-shell.ts), the cases with a shell
  // miss and with a non-shell miss, Codex's time per tool call, and the score on the cases the loop's run covers.
  runtime?: "codex";
  codex?: { shell: ShellCounts & { cases_missed: number }; other_miss_cases: number; tool_ms: { n: number; p50: number; p90: number }; web_search: "disabled"; loop_cases: AidenScore };
};

const median = (xs: readonly number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
};
const round = (n: number, places = 4) => Math.round(n * 10 ** places) / 10 ** places;

/** Per-case medians and the cached share across every call (cached ÷ all input tokens). */
export function costOf(runs: readonly { calls: number; usd: number; input: number; cached: number; fixed: boolean; failed?: string }[]): Report["cost"] {
  const input = runs.reduce((n, r) => n + r.input + r.cached, 0);
  return {
    calls_per_case: median(runs.map((r) => r.calls)),
    usd_per_case: round(median(runs.map((r) => r.usd)), 6),
    cached_share: input ? round(runs.reduce((n, r) => n + r.cached, 0) / input) : 0,
    fix_share: runs.length ? round(runs.filter((r) => r.fixed).length / runs.length) : 0,
    failed: runs.filter((r) => r.failed).length,
  };
}

export function baselineOf(cases: readonly { baseline: { calls: number; usd: number; cachedShare: number } }[]): Report["baseline"] {
  return {
    calls_per_case: median(cases.map((c) => c.baseline.calls)),
    usd_per_case: round(median(cases.map((c) => c.baseline.usd)), 6),
    cached_share: round(median(cases.map((c) => c.baseline.cachedShare))),
  };
}

export const count = (xs: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
};

// Strings a report may carry at any length: model ids and the names of its keys' values that are ids.
const LONG_OK = new Set(["model"]);
export const TEXT_MAX = 64;

/** The "no text leaves" check: every string in the report is at most 64 characters, except model ids. */
export function textFree(v: unknown, key = ""): boolean {
  if (typeof v === "string") return v.length <= TEXT_MAX || LONG_OK.has(key);
  if (Array.isArray(v)) return v.every((x) => textFree(x, key));
  if (v && typeof v === "object") return Object.entries(v).every(([k, x]) => k.length <= TEXT_MAX && textFree(x, k));
  return true;
}
