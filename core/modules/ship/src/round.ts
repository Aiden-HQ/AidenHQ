// One round for an adopted PR, as a pure decision over its settings, its bookkeeping and what the code host reports.
// Ported from the legacy rounds.ts: a stacked PR moves once its parent merged; a red check is re-run once per head, a title
// the title check rejects is fixed in place and a branch GitHub says is behind is updated, before the Engineer is woken;
// conflicts, red checks and members' comments or code review's findings go to the Engineer once per head; a green PR is
// merged; a cap, or a fix that ended with nothing pushed, holds the PR for a person.
import type { Facts } from "./codehost.ts";
import type { Settings } from "./settings.ts";

export type Fix = "conflicts" | "ci" | "review";
/** The code-made writes Ship makes at most once per head. */
export type Ask = "retarget" | "update" | "rerun" | "unwedge" | "title";
export type Book = {
  state: "active" | "stopped" | "held" | "closed";
  head: string;
  wakes: number;
  rounds: number;
  /** The head a merge was asked at, while that ask is recent; an older one is asked again (its answer was a refusal or was lost). */
  mergeAsked: string | null;
  ciRounds: number;
  /** How long ago (ms) each code-made write was asked at this head, and how many times it was asked. */
  asked: Partial<Record<Ask, number>>;
  tries: Partial<Record<Ask, number>>;
  /** The code-made writes GitHub took (their call delivered), by kind: only a re-run that happened starts a wait on it. */
  landed: Partial<Record<Ask, boolean>>;
  /** How many times the merge was asked at this head. */
  mergeAsks: number;
  /** The PR was moved onto the default branch: its base is brought in before it merges (until a new head shows it in). */
  retargeted: boolean;
  /** The fix asked at this head: whether its task has ended (then it ended with nothing pushed). */
  fixAsked: { fix: Fix; ended: boolean } | null;
  /** The PR's head is in a fork: no fix of the Engineer's can be pushed there. */
  fork: boolean;
  /** The repo's regenerating workflow owed a run on this head (made by a conflict fix): its newest run, and the head's age. */
  regen: { workflow: string; run: "done" | "failed" | "running" | "none"; ageMs: number } | null;
  /** How long ago the current head was first seen. */
  headAgeMs: number;
};
type HoldKind = "cap" | "stall" | "fork";
export type Decision =
  | { kind: "idle"; why: string }
  | { kind: "done" }
  | { kind: "fix"; fix: Fix }
  | { kind: "ask"; ask: Ask; title?: string }
  | { kind: "merge" }
  // `quiet`: a merge GitHub would not make waits for a person on the PR itself; its task's agent is not woken (its push
  // would cancel a person's approval).
  | { kind: "hold"; hold: HoldKind; why: string; quiet?: true };

/** A re-run is given this long to start before the head's red is judged again. */
const RERUN_GRACE_MS = 3 * 60_000;
/** A retarget or title edit that did not land is asked again after this long, while the facts still want it. */
const ASK_AGAIN_MS = 10 * 60_000;
/** Checks still running this long after the head arrived may be wedged (a job finished, its check never caught up). */
const WEDGE_MS = 20 * 60_000;
/** Asked this many times at one head without landing (a retarget, a title edit, a merge), a write holds the PR for a person. */
export const MAX_TRIES = 3;
/** How long one asked write (a branch update, the re-run of wedged jobs) has to show before a person is told. */
const LAND_MS = 10 * 60_000;
/** How long a head made by a conflict fix waits on the repo's regenerating workflow before a person is told. */
const REGEN_HOLD_MS = 30 * 60_000;
/** The check that judges a PR's title (a Conventional Commit), which no commit turns green. */
const TITLE_CHECK = "title";
const TYPES = ["feat", "fix", "docs", "chore", "test", "refactor", "perf", "ci", "build", "style", "revert"];
const CONVENTIONAL = new RegExp(`^(${TYPES.join("|")})(\\([a-z0-9][a-z0-9._/-]*\\))?!?: \\S`);

/** A title the title check takes, made from the PR's own: a leading type word kept as the type, else `chore`. */
export function conventionalTitle(title: string): string | undefined {
  const t = title.trim();
  if (!t || CONVENTIONAL.test(t)) return undefined;
  const m = /^([A-Za-z]+)(\([^)]*\))?(!)?:?\s+(\S.*)$/.exec(t);
  const type = m?.[1]?.toLowerCase();
  const fixed = m && type && TYPES.includes(type) ? `${type}${(m[2] ?? "").toLowerCase()}${m[3] ?? ""}: ${m[4] ?? ""}` : `chore: ${t}`;
  return CONVENTIONAL.test(fixed) ? fixed.slice(0, 256) : undefined;
}

/** Whether a fix kind is asked of the Engineer now, and which comes first: a conflict hides the checks, checks hide comments. */
export function wanted(s: Settings, f: Facts): Fix | undefined {
  if (f.dirty && s.fix.includes("conflicts")) return "conflicts";
  if (f.checks.state === "red" && s.fix.includes("ci")) return "ci";
  if ((f.member_comments > 0 || f.open_findings > 0) && s.fix.includes("review")) return "review";
  return undefined;
}

const over = (cap: number | null, n: number) => cap !== null && n >= cap;

/** A retarget or title edit not yet visible is asked again after a while, at most MAX_TRIES times at a head, then held. */
function again(b: Book, ask: "retarget" | "title", what: string, d: Decision, waiting: string): Decision {
  if ((b.asked[ask] ?? Infinity) < ASK_AGAIN_MS) return { kind: "idle", why: waiting };
  return (b.tries[ask] ?? 0) >= MAX_TRIES ? { kind: "hold", hold: "stall", why: `${what} did not land after ${MAX_TRIES} asks` } : d;
}

export function decide(s: Settings, b: Book, f: Facts, paused: boolean): Decision {
  if (f.state !== "open") return { kind: "done" };
  if (paused) return { kind: "idle", why: "ship is paused" };
  if (!s.enabled) return { kind: "idle", why: "ship is off for this repo" };
  if (b.state === "stopped" || f.draft || f.labels.includes(s.stop_label)) return { kind: "idle", why: "stopped: a draft or the stop label" };
  if (b.state === "held") return { kind: "idle", why: "held for a person" };
  // A stacked PR whose parent merged moves onto the default branch, then takes it in: its diff was reviewed against the old base.
  if (f.retarget) return again(b, "retarget", "moving the PR onto the default branch", { kind: "ask", ask: "retarget" }, "moving onto the default branch");
  // A head made by a conflict fix waits for the workflow that makes the generated paths again; it holds if that never comes.
  if (b.regen?.run === "failed") return { kind: "hold", hold: "stall", why: `the ${b.regen.workflow} workflow failed to regenerate the files` };
  if (b.regen && b.regen.run !== "done") return b.regen.ageMs >= REGEN_HOLD_MS ? { kind: "hold", hold: "stall", why: `the ${b.regen.workflow} workflow did not regenerate the files within 30 minutes` } : { kind: "idle", why: `waiting for ${b.regen.workflow} to regenerate the files` };
  // Ship pushes nothing to a fork's branch (no fix, no update): what a fork's PR needs there is a person's.
  const update = (why: string): Decision => (b.fork ? { kind: "hold", hold: "fork", why: `${why}, and Ship doesn't push to a fork` } : { kind: "ask", ask: "update" });
  // A branch update asked at this head that still leaves it behind after a while did not land: a person looks.
  const behind = (): Decision =>
    b.asked.update === undefined ? update("it is behind its base") : b.asked.update >= LAND_MS ? { kind: "hold", hold: "stall", why: "GitHub's branch update did not bring the base in" } : { kind: "idle", why: "the branch is being updated" };
  // Nothing moves on the head it was retargeted at: the update's new head (or GitHub's word that there is nothing to bring in,
  // subscriber.ts `onOutcome`) ends the wait.
  if (b.retargeted) return b.asked.update === undefined ? update("it must take the default branch in") : behind();
  const fix = wanted(s, f);
  // A fix already asked at this head is waited for; one whose task ended with nothing pushed needs a person.
  if (fix && b.fixAsked?.fix === fix) return b.fixAsked.ended ? { kind: "hold", hold: "stall", why: `the ${fix} fix ended without a new commit` } : { kind: "idle", why: `waiting for the ${fix} fix` };
  if (fix === "ci") {
    const title = f.checks.failing.every((n) => n.toLowerCase() === TITLE_CHECK) ? conventionalTitle(f.title) : undefined;
    if (title) return again(b, "title", "the title fix", { kind: "ask", ask: "title", title }, "the title was fixed; its check runs again");
    if (f.behind) return behind();
    if (b.asked.rerun === undefined) return { kind: "ask", ask: "rerun" };
    if (b.asked.rerun < RERUN_GRACE_MS) return { kind: "idle", why: "the red checks are being re-run" };
  }
  if (fix) {
    // The push gate can't verify an Engineer's push onto a fork's branch yet: a fork's fix is a person's.
    if (b.fork) return { kind: "hold", hold: "fork", why: `it needs a ${fix} fix, and Ship can't push fixes to a fork` };
    if (over(s.caps.rounds, b.rounds)) return { kind: "hold", hold: "cap", why: `the round cap (${s.caps.rounds}) is reached` };
    if (over(s.caps.wakes_per_head, b.wakes)) return { kind: "hold", hold: "cap", why: `the fixes asked at this head reached the cap (${s.caps.wakes_per_head})` };
    if (fix === "ci" && over(s.caps.ci_rounds, b.ciRounds)) return { kind: "hold", hold: "cap", why: `the CI fix rounds reached the cap (${s.caps.ci_rounds})` };
    return { kind: "fix", fix };
  }
  if (f.checks.state === "pending") {
    // Only a re-run GitHub took starts the wait for a hold; one refused (no stuck job yet: checks still really running) is
    // asked again after as long, and the PR merges as usual once its checks pass.
    const asked = b.asked.unwedge;
    if (asked !== undefined && b.landed.unwedge && asked >= WEDGE_MS) return { kind: "hold", hold: "stall", why: "its checks still had not finished 20 minutes after their stuck jobs were re-run" };
    return b.headAgeMs >= WEDGE_MS && (asked === undefined || (!b.landed.unwedge && asked >= WEDGE_MS)) ? { kind: "ask", ask: "unwedge" } : { kind: "idle", why: "checks are still running" };
  }
  if (f.checks.state !== "green") return { kind: "idle", why: "a check is red and this repo's fixes don't cover it" };
  // Behind a branch that requires up-to-date PRs, or a repo that keeps every PR current: GitHub's update branch, once per head.
  if (f.behind) return behind();
  if (s.rebase === "behind" && !b.fork && b.asked.update === undefined) return { kind: "ask", ask: "update" };
  // The code host's own verdict (checks, code review, receipts, the merge queue) comes first: a merge is asked only when it says merge.
  if (!f.ready) return { kind: "idle", why: "waiting for the code host's merge verdict" };
  // A repo code review doesn't watch has no tier: its own `unwatched` rule says whether Ship merges it.
  const rule = f.tier ? s.by_tier[f.tier].merge : s.unwatched.merge;
  if (rule !== "ready") return { kind: "idle", why: "this repo's settings leave the merge to a person" };
  if (b.mergeAsked === f.head) return { kind: "idle", why: "the merge was asked for at this head" };
  if (b.mergeAsks >= MAX_TRIES) return { kind: "hold", hold: "stall", why: `GitHub did not merge it after ${MAX_TRIES} asks at this head`, quiet: true };
  return { kind: "merge" };
}

/** The status note a person reads on the PR, in fixed words: what Ship is doing, coarsely, so it changes only with the state. */
export function statusLine(d: Decision | { kind: "adopted" } | { kind: "stopped" }): string | undefined {
  switch (d.kind) {
    case "adopted":
    case "fix":
    case "ask":
      return "Ship is taking this pull request to merge: it fixes conflicts, red checks and review comments, and merges once everything passes. Add the `ship:stop` label to stop it.";
    case "merge":
      return "Ship asked to merge this pull request: everything passed at its current head.";
    case "hold":
      return `Ship stopped working on this pull request: ${d.why}. A new commit or a new hand-off (the \`ship\` label or \`/ship\`) resumes it.`;
    case "stopped":
      return "Ship is paused on this pull request (a draft or the stop label). Take it off to resume.";
    case "idle":
    case "done":
      return undefined;
    default: {
      const never: never = d;
      return never;
    }
  }
}
