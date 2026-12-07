// One round for an adopted PR, as a pure decision over its settings, its bookkeeping and what the code host reports.
// Ported from the legacy rounds.ts's normal path: conflicts, red checks and members' comments go to the Engineer once per
// head; a green PR is merged; a cap stops the rounds and holds the PR for a person; an approved PR gets no fix at all (`approved: hold`, the default). Ship never edits or approves anything.
import type { Facts } from "./codehost.ts";
import type { Settings } from "./settings.ts";

export type Fix = "conflicts" | "ci" | "review";
/** `mergeAsked`: the head a merge was asked at, while that ask is recent; an older one is asked again (its answer was a refusal or was lost). */
export type Book = { state: "active" | "stopped" | "held" | "closed"; head: string; wakes: number; rounds: number; mergeAsked: string | null; ciRounds: number };
export type Decision =
  | { kind: "idle"; why: string }
  | { kind: "done" }
  | { kind: "fix"; fix: Fix }
  | { kind: "merge" }
  | { kind: "hold"; why: string };

/** Whether a fix kind is asked of the Engineer now, and which comes first: a conflict hides the checks, checks hide comments. */
export function wanted(s: Settings, f: Facts): Fix | undefined {
  if (f.dirty && s.fix.includes("conflicts")) return "conflicts";
  if (f.checks.state === "red" && s.fix.includes("ci")) return "ci";
  if ((f.member_comments > 0 || f.review.open_findings > 0) && s.fix.includes("review")) return "review";
  return undefined;
}

const over = (cap: number | null, n: number) => cap !== null && n >= cap;

export function decide(s: Settings, b: Book, f: Facts, paused: boolean): Decision {
  if (f.state !== "open") return { kind: "done" };
  if (paused) return { kind: "idle", why: "ship is paused" };
  if (!s.enabled) return { kind: "idle", why: "ship is off for this repo" };
  if (b.state === "stopped" || f.draft || f.labels.includes(s.stop_label)) return { kind: "idle", why: "stopped: a draft or the stop label" };
  if (b.state === "held") return { kind: "idle", why: "held until a person hands it over again" };
  const fix = wanted(s, f);
  // An approved PR keeps the head its reviewer saw: Ship pushes nothing to it, and a merge it can still ask for.
  if (fix && f.approved && s.approved === "hold") return { kind: "idle", why: `approved: ship doesn't push to it (${fix} is left to a person)` };
  if (fix) {
    if (over(s.caps.rounds, b.rounds)) return { kind: "hold", why: `the round cap (${s.caps.rounds}) is reached` };
    if (over(s.caps.wakes_per_head, b.wakes)) return { kind: "hold", why: `the fixes asked at this head reached the cap (${s.caps.wakes_per_head})` };
    if (fix === "ci" && over(s.caps.ci_rounds, b.ciRounds)) return { kind: "hold", why: `the CI fix rounds reached the cap (${s.caps.ci_rounds})` };
    return { kind: "fix", fix };
  }
  if (f.checks.state === "pending") return { kind: "idle", why: "checks are still running" };
  if (f.checks.state !== "green") return { kind: "idle", why: "a check is red and this repo's fixes don't cover it" };
  // The code host's own verdict (checks, code review, receipts) comes first: a merge is asked only when it says merge.
  if (!f.ready) return { kind: "idle", why: "waiting for the code host's merge verdict (code review, receipts)" };
  // A repo code review doesn't watch has no tier: its own `unwatched` rule says whether Ship merges it.
  const rule = f.tier ? s.by_tier[f.tier].merge : s.unwatched.merge;
  if (rule !== "ready") return { kind: "idle", why: "this repo's settings leave the merge to a person" };
  if (b.mergeAsked === f.head) return { kind: "idle", why: "the merge was asked for at this head" };
  return { kind: "merge" };
}
