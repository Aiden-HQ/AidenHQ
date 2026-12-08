import { agentKey, type EvalCase } from "./cases.ts";
import type { AidenReplay } from "./tape.ts";

// References, scores and verdicts. Pure. The thresholds are fixed before any run: change one only in a reviewed PR that
// says why. [R:core.evals-on-recorded-tasks]

const COVERAGE_MIN = 0.8;
const AIDEN_SHARE_MIN = 0.5;
const DELEGATION_MIN = 0.9;
const MIN_AIDEN_RUNS = 100;
export const MIN_DAYS = 2;

export type Verdict = { verdict: "pass" | "fail" | "insufficient"; failed: string[] };

export type JudgeVerdict = { winner: "new" | "today" | "tie"; reason?: string };
export type AidenScore = Verdict & { runs: number; wins: number; ties: number; losses: number; share: number; delegation: { today: number; matched: number; rate: number } };

export function scoreAiden(o: { cases: readonly EvalCase[]; runs: readonly AidenReplay[]; verdicts: ReadonlyMap<string, JudgeVerdict>; coverage: number; days: number }): AidenScore {
  const judged = o.runs.filter((r) => o.verdicts.has(r.id));
  const count = (w: JudgeVerdict["winner"]) => judged.filter((r) => o.verdicts.get(r.id)?.winner === w).length;
  const wins = count("new");
  const ties = count("tie");
  const share = judged.length ? (wins + ties / 2) / judged.length : 0;
  const byId = new Map(o.cases.map((c) => [c.id, c]));
  const delegating = o.runs.filter((r) => {
    const ref = byId.get(r.id)?.reference;
    return ref?.kind === "aiden" && ref.delegated.length > 0;
  });
  const matched = delegating.filter((r) => {
    const ref = byId.get(r.id)?.reference;
    const got = new Set(r.delegated.map(agentKey));
    return ref?.kind === "aiden" && ref.delegated.every((k) => got.has(agentKey(k)));
  }).length;
  const rate = delegating.length ? matched / delegating.length : 1;
  const failed = [...(share < AIDEN_SHARE_MIN ? ["judge_share"] : []), ...(rate < DELEGATION_MIN ? ["delegation"] : []), ...(o.coverage < COVERAGE_MIN ? ["coverage"] : [])];
  const small = judged.length < MIN_AIDEN_RUNS || o.days < MIN_DAYS;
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
