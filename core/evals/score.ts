import type { EvalCase } from "./cases.ts";
import type { Replay } from "./tape.ts";

// The pass rules, fixed before any run: the blind pairwise judge's share for the new side, the delegations the recorded runs
// made that the replays make too, and coverage. [R:core.evals-on-recorded-tasks]
const COVERAGE_MIN = 0.8;
const SHARE_MIN = 0.5;
const DELEGATION_MIN = 0.9;
const MIN_RUNS = 100;
export const MIN_DAYS = 2;

export type Verdict = { verdict: "pass" | "fail" | "insufficient"; failed: string[] };
export type JudgeVerdict = { winner: "new" | "today" | "tie"; reason?: string };
export type Score = Verdict & { runs: number; wins: number; ties: number; losses: number; share: number; delegation: { today: number; matched: number; rate: number } };

export function scoreRuns(o: { cases: readonly EvalCase[]; runs: readonly Replay[]; verdicts: ReadonlyMap<string, JudgeVerdict>; coverage: number; days: number }): Score {
  const judged = o.runs.filter((r) => o.verdicts.has(r.id));
  const count = (w: JudgeVerdict["winner"]) => judged.filter((r) => o.verdicts.get(r.id)?.winner === w).length;
  const wins = count("new");
  const ties = count("tie");
  const share = judged.length ? (wins + ties / 2) / judged.length : 0;
  const byId = new Map(o.cases.map((c) => [c.id, c]));
  const delegating = o.runs.filter((r) => (byId.get(r.id)?.reference.delegated.length ?? 0) > 0);
  const matched = delegating.filter((r) => {
    const got = new Set(r.delegated);
    return byId.get(r.id)?.reference.delegated.every((k) => got.has(k)) === true;
  }).length;
  const rate = delegating.length ? matched / delegating.length : 1;
  const failed = [...(share < SHARE_MIN ? ["judge_share"] : []), ...(rate < DELEGATION_MIN ? ["delegation"] : []), ...(o.coverage < COVERAGE_MIN ? ["coverage"] : [])];
  const small = judged.length < MIN_RUNS || o.days < MIN_DAYS;
  return {
    runs: judged.length,
    wins,
    ties,
    losses: count("today"),
    share,
    delegation: { today: delegating.length, matched, rate },
    verdict: failed.length ? "fail" : small ? "insufficient" : "pass",
    failed: small ? [...failed, "size"] : failed,
  };
}
