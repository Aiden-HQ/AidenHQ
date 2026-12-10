// One round for an adopted PR, as a pure decision over its settings, its bookkeeping and what the code host reports.
// Ported from the legacy rounds.ts: a stacked PR moves once its parent merged; a red check is re-run once per head, a title
// the title check rejects is fixed in place and a branch GitHub says is behind is updated, before the Engineer is woken;
// conflicts, red checks and members' comments or code review's findings go to the Engineer once per head; a green PR is
// merged; a cap, or a fix that ended with nothing pushed, holds the PR for a person.
import type { Facts } from "./codehost.ts";
import type { Settings } from "./settings.ts";

export type Fix = "conflicts" | "ci" | "review" | "carry";
/** What the approval check said, as Ship reads it (approval-carry's verdict reason): `outage` and `pending` are the checker's to finish, `person` needs a person's approval, `substantive` is a change a person must see. */
export type Carry = "outage" | "person" | "substantive";
/** The code-made writes Ship makes at most once per head. */
export type Ask = "retarget" | "update" | "rerun" | "unwedge" | "title" | "fork_review" | "approve" | "unapprove";
/** The writes kept in `asks`: the code-made ones above, and one resolve of the open review threads per head. */
export type Asked = Ask | "resolve";
export type Book = {
  state: "active" | "stopped" | "held" | "closed";
  head: string;
  wakes: number;
  rounds: number;
  /** The head a merge was asked at, while that ask is recent; an older one is asked again (its answer was a refusal or was lost). */
  mergeAsked: string | null;
  /** GitHub's merge state was read stale at this head and its backoff has not passed (a settle, never a merge ask). */
  settleWait: boolean;
  ciRounds: number;
  /** How long ago (ms) each code-made write was asked at this head, and how many times it was asked. */
  asked: Partial<Record<Asked, number>>;
  tries: Partial<Record<Asked, number>>;
  /** The code-made writes GitHub took (their call delivered), by kind: only a re-run that happened starts a wait on it. */
  landed: Partial<Record<Asked, boolean>>;
  /** The PR was moved onto the default branch: its base is brought in before it merges (until a new head shows it in). */
  retargeted: boolean;
  /** The fix asked at this head (whatever it covered), or one still at work from an earlier head: whether its task has ended
   *  (then it ended with nothing pushed). */
  fixAsked: { ended: boolean } | null;
  /** A Ship-filed fix task is still at work: the round waits for it even when nothing is wanted at this head. */
  busy: boolean;
  /** What the approval check says while it fails (null when it doesn't, or the module isn't answering). */
  carry: Carry | null;
  /** The head the one smaller retry of the approval check was asked at; a later head that still fails is dismissed. */
  carryHead: string | null;
  /** The review threads (root comment ids) fix tasks of this hand-off were asked to answer: `before` at earlier heads (their push landed: Ship resolves them), `here` at this head (their task is still to push). */
  threads: { before: number[]; here: { ids: number[]; ended: boolean } | null };
  /** The PR's head is in a fork: no fix of the Engineer's can be pushed there. */
  fork: boolean;
  /** The repo's regenerating workflow owed a run on this head (made by a conflict fix): its newest run, and the head's age. */
  regen: { workflow: string; run: "done" | "failed" | "running" | "none"; ageMs: number } | null;
  /** How long ago the current head was first seen. */
  headAgeMs: number;
  /** The hold's `held_for`, and its reason: a `repair` hold releases itself once its blocker clears. */
  heldFor: string | null;
  heldWhy: string | null;
};
type HoldKind = "cap" | "stall" | "fork";
export type Decision =
  | { kind: "idle"; why: string }
  // A repair hold whose blocker is still there: the adoption stays held, and the next round reads it again.
  | { kind: "repair"; why: string }
  | { kind: "done" }
  | { kind: "fix"; fixes: Fix[] }
  // The retry did not carry the approval: dismiss what could not be carried and ask a person to look again.
  | { kind: "reapprove" }
  // The review threads still open (a repo may require them resolved): by the root comment each resolve names.
  | { kind: "resolve"; threads: number[] }
  | { kind: "ask"; ask: Ask; title?: string }
  | { kind: "merge" }
  // Everything Ship judges passes and GitHub has not said it can merge yet (its merge state is stale after the base moved): read
  // again on the merge's backoff, never held (subscriber.ts).
  | { kind: "settle"; why: string }
  // `quiet`: a merge GitHub would not make waits for a person on the PR itself; its task's agent is not woken (its push
  // would cancel a person's approval).
  | { kind: "hold"; hold: HoldKind; why: string; quiet?: true; repair?: true };

/** A re-run is given this long to start before the head's red is judged again. */
const RERUN_GRACE_MS = 3 * 60_000;
/** A retarget or title edit that did not land is asked again after this long, while the facts still want it. */
const ASK_AGAIN_MS = 10 * 60_000;
/** Checks still running this long after the head arrived may be wedged (a job finished, its check never caught up). */
const WEDGE_MS = 20 * 60_000;
/** Asked this many times at one head without landing (a retarget, a title edit), a write holds the PR for a person. */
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
export function wantedAll(s: Settings, f: Facts, b: Pick<Book, "carry" | "carryHead" | "threads">): Fix[] {
  const out: Fix[] = [];
  if (f.dirty && s.fix.includes("conflicts")) out.push("conflicts");
  // A part of the check list decides nothing: a red run whose newer green one is on an unread page is no red at all.
  if (f.checks.state === "red" && f.checks.complete && s.fix.includes("ci")) out.push("ci");
  // An open thread no task was asked to answer is asked for once; after that fix it is resolved, not fixed again.
  const unasked = f.threads.some((t) => !b.threads.before.includes(t.comment) && !b.threads.here?.ids.includes(t.comment));
  if ((f.member_comments > 0 || f.open_findings > 0 || unasked) && s.fix.includes("review")) out.push("review");
  // The approval check could not carry the approval: one smaller retry at this head, before anyone is asked.
  if (f.holds === "fail" && b.carry === "substantive" && (b.carryHead === null || b.carryHead === f.head)) out.push("carry");
  return out;
}

const over = (cap: number | null, n: number) => cap !== null && n >= cap;

/** A retarget or title edit not yet visible is asked again after a while, at most MAX_TRIES times at a head, then held. */
function again(b: Book, ask: "retarget" | "title" | "fork_review" | "approve" | "unapprove", what: string, d: Decision, waiting: string): Decision {
  if ((b.asked[ask] ?? Infinity) < ASK_AGAIN_MS) return { kind: "idle", why: waiting };
  return (b.tries[ask] ?? 0) >= MAX_TRIES ? { kind: "hold", hold: "stall", why: `${what} did not land after ${MAX_TRIES} asks` } : d;
}

export function decide(s: Settings, b: Book, f: Facts, paused: boolean): Decision {
  if (f.state !== "open") return { kind: "done" };
  if (paused) return { kind: "idle", why: "ship is paused" };
  if (!s.enabled) return { kind: "idle", why: "ship is off for this repo" };
  if (b.state === "stopped" || f.draft || f.labels.includes(s.stop_label)) return { kind: "idle", why: "stopped: a draft or the stop label" };
  if (b.state === "held" && b.heldFor !== "repair") return { kind: "idle", why: "held for a person" };
  // A blocker outside the repo's fixes is Ship's own repair hold: it may clear without a push, so the next round reads it again.
  const blocked = (why: string): Decision => (b.state === "held" && b.heldFor === "repair" && b.heldWhy === why ? { kind: "repair", why } : { kind: "hold", hold: "stall", why, repair: true });
  // The App's approval of an earlier commit may still count for GitHub's rules (whoever merges): dismissed first, whatever else is
  // being waited for, and before the PR is approved afresh or merges.
  if (f.staleApproval) return again(b, "unapprove", "dismissing the App's earlier approval", { kind: "ask", ask: "unapprove" }, "the App's earlier approval is being dismissed");
  // A fork's code is a stranger's: code review reviews it before Ship does anything else with it (the review is asked at the head, and
  // its call must have delivered).
  if (b.fork && !b.landed.fork_review) return again(b, "fork_review", "code review's review of the fork", { kind: "ask", ask: "fork_review" }, "waiting for code review's review of the fork");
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
  // A fix task still at work holds every branch update until it ends: its push may still change this head (a retarget's included).
  if (b.busy) return { kind: "idle", why: "a fix task is still at work" };
  // Nothing moves on the head it was retargeted at: the update's new head (or GitHub's word that there is nothing to bring in,
  // subscriber.ts `onOutcome`) ends the wait.
  if (b.retargeted) return b.asked.update === undefined ? update("it must take the default branch in") : behind();
  const fixes = wantedAll(s, f, b);
  const fix = fixes[0];
  // A fix already asked at this head is waited for; one whose task ended with nothing pushed needs a person.
  if (fix && b.fixAsked) return b.fixAsked.ended ? { kind: "hold", hold: "stall", why: `the ${fixes.join(" and ")} fix ended without a new commit` } : { kind: "idle", why: `waiting for the ${fixes.join(" and ")} fix` };
  // The retry did not carry the approval (a later head fails again): the approvals it could not carry are dismissed and a person is asked.
  if (!fix && f.holds === "fail" && b.carry === "substantive" && b.carryHead !== null) return { kind: "reapprove" };
  // The approval check is the checker's or a person's to finish, not Ship's: no re-run, no fix.
  if (!fix && f.holds === "fail") return { kind: "idle", why: b.carry === "person" ? "waiting for a person's approval" : "the approval checker is judging this head" };
  if (fix === "ci") {
    const title = f.checks.failing.every((n) => n.toLowerCase() === TITLE_CHECK) ? conventionalTitle(f.title) : undefined;
    if (title) return again(b, "title", "the title fix", { kind: "ask", ask: "title", title }, "the title was fixed; its check runs again");
    if (f.behind) return behind();
    if (b.asked.rerun === undefined) return { kind: "ask", ask: "rerun" };
    if (b.asked.rerun < RERUN_GRACE_MS) return { kind: "idle", why: "the red checks are being re-run" };
  }
  if (fix) {
    // The push gate can't verify an Engineer's push onto a fork's branch yet: a fork's fix is a person's.
    if (b.fork) return { kind: "hold", hold: "fork", why: `it needs a ${fixes.join(" and ")} fix, and Ship can't push fixes to a fork` };
    if (over(s.caps.rounds, b.rounds)) return { kind: "hold", hold: "cap", why: `the round cap (${s.caps.rounds}) is reached` };
    if (over(s.caps.wakes_per_head, b.wakes)) return { kind: "hold", hold: "cap", why: `the fixes asked at this head reached the cap (${s.caps.wakes_per_head})` };
    if (fixes.includes("ci") && over(s.caps.ci_rounds, b.ciRounds)) return { kind: "hold", hold: "cap", why: `the CI fix rounds reached the cap (${s.caps.ci_rounds})` };
    return { kind: "fix", fixes };
  }
  // Review threads still open (a repo may require them resolved to merge): those a task answered at an earlier head are resolved, once
  // per head; those asked at this head wait for their task; one that GitHub did not take, or none the token may resolve, is a person's.
  if (f.threads.length) {
    const here = b.threads.here;
    if (here && f.threads.some((t) => here.ids.includes(t.comment))) return here.ended ? { kind: "hold", hold: "stall", why: "the review fix ended without a new commit" } : { kind: "idle", why: "waiting for the review fix" };
    const mine = f.threads.filter((t) => b.threads.before.includes(t.comment));
    if (!mine.length) return blocked("review threads are open and this repo's fixes don't cover them");
    const can = mine.filter((t) => t.canResolve);
    if (!can.length) return { kind: "hold", hold: "stall", why: "a review thread is open and Ship can't resolve it: a person resolves it" };
    if (b.asked.resolve === undefined) return { kind: "resolve", threads: can.map((t) => t.comment) };
    if (b.asked.resolve >= LAND_MS) return { kind: "hold", hold: "stall", why: "a review thread is still open after Ship resolved it: a person resolves it" };
    return { kind: "idle", why: "the review threads are being resolved" };
  }
  if (!f.checks.complete) return { kind: "idle", why: "its checks could not all be read" };
  if (f.checks.state === "pending") {
    // Only a re-run GitHub took starts the wait for a hold; one refused (no stuck job yet: checks still really running) is
    // asked again after as long, and the PR merges as usual once its checks pass.
    const asked = b.asked.unwedge;
    if (asked !== undefined && b.landed.unwedge && asked >= WEDGE_MS) return { kind: "hold", hold: "stall", why: "its checks still had not finished 20 minutes after their stuck jobs were re-run" };
    return b.headAgeMs >= WEDGE_MS && (asked === undefined || (!b.landed.unwedge && asked >= WEDGE_MS)) ? { kind: "ask", ask: "unwedge" } : { kind: "idle", why: "checks are still running" };
  }
  if (f.checks.state !== "green") return blocked("a check is red and this repo's fixes don't cover it");
  // Behind a branch that requires up-to-date PRs, or a repo that keeps every PR current: GitHub's update branch, once per head.
  if (f.behind) return behind();
  // After a person approved, no optional update: each push cancels an approval a repo's rules may count.
  if (s.rebase === "behind" && !f.approved && !b.fork && b.asked.update === undefined) return { kind: "ask", ask: "update" };
  // Everything passes and the branch rules ask for an approving review: the GitHub App's approval where the tier's `approve` is `on`
  // (`observe` only says it would), else a person's.
  if (f.needsApproval) {
    const approve = f.tier ? s.by_tier[f.tier].approve : "off";
    // The App's own approval is on this head and the rules still ask for a review: another reviewer's, not a second one of ours.
    if (f.appApproved) return { kind: "idle", why: "the App approved this head, and the branch rules still need another approving review from a person" };
    if (approve === "off") return { kind: "idle", why: "waiting for a person's approving review" };
    if (approve === "observe") return { kind: "idle", why: `tier \`${String(f.tier)}\`: the App would approve here (approve is observe), so a person's review is awaited` };
    return again(b, "approve", "the App's approval", { kind: "ask", ask: "approve" }, "the App's approval was asked for at this head");
  }
  // The code host's own verdict (checks, code review, receipts, the merge queue) comes first: a merge is asked only when it says merge.
  // One it says needs something done (a change request, a skipped scan) holds the PR where a person and the Fleet
  // Steward see why; waiting on it would never end. The hold is quiet: only a person can clear its blocker, and a push from the fix's
  // agent would cancel an approval without clearing it (subscriber.ts rechecks the verdict as branch rules change).
  if (!f.ready && f.verdict.do === "fail") return { kind: "hold", hold: "stall", why: refusesWhy(f.verdict.why), quiet: true };
  // A repo code review doesn't watch has no tier: its own `unwatched` rule says whether Ship merges it.
  const rule = f.tier ? s.by_tier[f.tier].merge : s.unwatched.merge;
  if (!f.ready && f.settling && rule === "ready") return b.settleWait || b.mergeAsked === f.head ? { kind: "idle", why: `waiting for GitHub: ${f.verdict.why}` } : { kind: "settle", why: f.verdict.why };
  if (!f.ready) return { kind: "idle", why: `waiting for the code host's merge verdict${f.verdict.why ? `: ${f.verdict.why}` : ""}` };
  if (rule !== "ready") return { kind: "idle", why: "this repo's settings leave the merge to a person" };
  if (b.mergeAsked === f.head) return { kind: "idle", why: "the merge was asked for at this head" };
  return { kind: "merge" };
}

/** The start of a hold on the code host's `fail` verdict: it lifts at the same head once that verdict no longer fails (subscriber.ts). */
export const REFUSES = "the code host won't merge it: ";
/** Its words for one verdict, with the code host's own reason when it gave one. */
export const refusesWhy = (why: string | undefined) => `${REFUSES}${why || "no reason given"}`;
// A held or paused status: the next round that works the PR again says so with the hand-off line.
export const HELD = "Ship stopped working on this pull request: ";
export const PAUSED = "Ship is paused on this pull request (a draft or the stop label). Take it off to resume.";

/** The status note a person reads on the PR, in fixed words: what Ship is doing, coarsely, so it changes only with the state. */
export function statusLine(d: Decision | { kind: "adopted" } | { kind: "stopped" } | { kind: "refused" | "stale"; why: string }): string | undefined {
  switch (d.kind) {
    case "refused":
      return `GitHub refused Ship's merge of this pull request: ${d.why}. Ship asks again soon, then less often (at most hourly).`;
    case "stale":
      return `GitHub has not said this pull request can merge, though everything Ship checks passes: ${d.why}. Ship keeps checking, at most hourly.`;
    case "adopted":
      return "Ship is taking this pull request to merge: it fixes conflicts, red checks and review comments, and merges once everything passes. Add the `ship:stop` label to stop it.";
    case "merge":
      return "Ship asked to merge this pull request: everything passed at its current head.";
    case "reapprove":
      return "Ship asked for a fresh review of this pull request: the approval check could not carry the earlier approval to its current head. A person's new approval resumes it.";
    case "hold":
      return `${HELD}${d.why}. ${d.hold === "cap" ? "A person lifts it, or a new hand-off (the `ship` label or `/ship`) resumes it." : "A new commit or a new hand-off (the `ship` label or `/ship`) resumes it."}`;
    case "stopped":
      return PAUSED;
    // The hand-off is acknowledged once (`adopted`); a later fix round has nothing of its own to say, so the last status stands.
    case "fix":
    case "settle":
    case "ask":
    case "resolve":
    case "idle":
    case "repair":
    case "done":
      return undefined;
    default: {
      const never: never = d;
      return never;
    }
  }
}
