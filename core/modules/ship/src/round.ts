// One round for an adopted PR, as a pure decision over its settings, its bookkeeping and what the code host reports: what Ship does
// now, or what it waits on, who acts on that and when a round is next worth running. Nothing here is a stored hold: every wait is
// derived again each round from the facts and the per-head rows, so a new head or hand-off clears it by construction.
// A stacked PR moves once its parent merged; a red check is re-run once per head, a title the
// title check rejects is fixed in place and a branch GitHub says is behind is updated, before the Engineer is woken; conflicts, red
// checks and members' comments or code review's findings go to the Engineer as one task; a green PR is merged. Whatever did not
// land, or a fix that pushed nothing, is asked again after a wait that doubles (never capped: a stuck one is reported).
import type { Facts } from "./codehost.ts";
import { isStopLabel, type Settings } from "./settings.ts";

export type Fix = "conflicts" | "ci" | "review" | "carry" | "intent";
/** What the approval check said, as Ship reads it (approval-carry's verdict reason): `outage` is the checker's to finish, `approval` needs a person's approval, `changes` a reviewer asked for changes, `substantive` is a change a person must see. */
export type Carry = "outage" | "approval" | "changes" | "substantive";
/** The code-made writes Ship makes at most once per head. */
// `settle`: a read again of a PR GitHub has not yet called mergeable (nothing is sent; its tries pace the reads).
export type Ask = "retarget" | "update" | "rerun" | "unwedge" | "title" | "fork_review" | "approve" | "unapprove" | "settle";
/** The writes kept in `asks`: the code-made ones above, the resolve of the open review threads, the approval check's dismissal, and the review Ship requests of a person. */
export type Asked = Ask | "resolve" | "dismiss" | "review";
export type Book = {
  head: string;
  wakes: number;
  rounds: number;
  /** The head a merge was last asked at, how long ago, and how many times at that head. */
  mergeAsked: { head: string; agoMs: number } | null;
  mergeAsks: number;
  /** GitHub's refusal of the merge (direct or through its stack API), and how long ago: asked again on `refusedWait` while it lasts. */
  refused: { why: string; agoMs: number } | null;
  ciRounds: number;
  /** How long ago (ms) each code-made write was last asked at this head, how many times, whether GitHub took it, and the words of a refusal that keeps it from going again at this head. */
  asked: Partial<Record<Asked, number>>;
  /** The base tip the update at this head was asked against: a later tip is asked afresh, even at the same head. */
  updateBase: string | null;
  tries: Partial<Record<Asked, number>>;
  landed: Partial<Record<Asked, boolean>>;
  refusedAsk: Partial<Record<Asked, string>>;
  /** The PR was moved onto the default branch: its base is brought in before it merges (until a new head shows it in). */
  retargeted: boolean;
  /** The fixes filed at this head (this hand-off) that cover what is wanted now, all ended with nothing pushed: how many, and how long ago the last ended. A covering one still open is `busy`. */
  fixEnded: { n: number; counted: number; agoMs: number; rest: { n: number; agoMs: number } | null } | null;
  /** A Ship-filed fix at this head whose publish GitHub refused (its code and reason); a repository-rule refusal holds the PR for a person. */
  publishRefused: { code: string; reason: string } | null;
  /** A Ship-filed fix task still open on the PR (one at a time, whatever head it was asked at): at work, not started yet, or its run ended and its grace runs (ms left). */
  busy: { kind: "working"; leftMs?: number } | { kind: "queued"; leftMs: number } | { kind: "settling"; leftMs: number } | { kind: "capped" } | null;
  /** What the approval check says while it fails (null when it doesn't, or the module isn't answering). */
  carry: Carry | null;
  /** The head the one smaller retry of the approval check was asked at; a later head that still fails is dismissed. */
  carryHead: string | null;
  /** What a conflict fix's merge undid of the PR's own change at this head (files it deletes brought back, files it adds dropped). */
  intentBroken: string | null;
  /** A conflict merge whose intent could not be checked at this head: the PR waits for a person to verify it. */
  intentUnverified: string | null;
  /** The review threads (root comment ids) fix tasks of this hand-off were asked to answer: `before` at earlier heads (their push landed: Ship resolves them), `here` at this head (their task is still to push). */
  threads: { before: number[]; here: { ids: number[]; ended: boolean } | null };
  /** The PR's head is in a fork: no fix of the Engineer's can be pushed there. */
  fork: boolean;
  /** A fork's PR got a commit Ship can't vouch for, or stopped letting maintainers push: why it needs a fresh hand-off. */
  needsHandoff: string | null;
  /** The repo's regenerating workflow owed a run on this head (made by a conflict fix): its newest run, and the head's age. */
  regen: { workflow: string; run: "done" | "failed" | "running" | "none"; ageMs: number } | null;
  /** How long ago the current head was first seen. */
  headAgeMs: number;
};

/** Who acts on a wait. */
export type Owner = "ship" | "engineer" | "github" | "checker" | "code_review" | "person";
const MIN = 60_000;
const HOUR = 60 * MIN;
/** How often a wait on GitHub's word that may change with no event of the PR's own (checks still running or unread, the code host's
 *  merge verdict not in yet: its merge state is worked out lazily) is read again: a PR ready by then merges within minutes. */
const SOON = 2 * MIN;
/** How often a person's wait is read again: most end on an event or a change the feed's snapshot shows, but some end on something
 *  neither shows (a branch rule or a check's required flag changed, a thread resolved, a retention gap): never the path of a merge. */
const PERSON_RECHECK = 30 * MIN;
/**
 * Every wait Ship makes, with who acts on it and how long a machine's wait may last before it is late (the PR and `ship_status`
 * say so; Ship keeps retrying). A person's wait has no bound: the PR says what it waits on, and Ship asks a review where a
 * person's approval is all that is left. `hold`: the PR says Ship stopped working on it, and its people are told once (`quiet`:
 * only its author is assigned, a fleet PR's task is not woken: its push would cancel an approval); `cap` words the hold as a cap.
 * Every wait is read again when its PR changes (an event of its own, or the feed's snapshot), and at the soonest of when it says,
 * its `recheck` and its bound; a person's wait at least every PERSON_RECHECK.
 */
export const WAITS = {
  paused: { owner: "person", bound: null },
  off: { owner: "person", bound: null },
  stopped: { owner: "person", bound: null },
  fork_handoff: { owner: "person", bound: null, hold: true },
  fork_fix: { owner: "person", bound: null, hold: true },
  fork_behind: { owner: "person", bound: null, hold: true },
  fork_review: { owner: "code_review", bound: HOUR },
  unapprove: { owner: "ship", bound: HOUR },
  retarget: { owner: "ship", bound: HOUR },
  regen: { owner: "github", bound: HOUR },
  regen_late: { owner: "person", bound: null, hold: true },
  regen_failed: { owner: "person", bound: null, hold: true },
  fix_working: { owner: "engineer", bound: 3 * HOUR },
  fix_queued: { owner: "engineer", bound: HOUR },
  fix_settling: { owner: "engineer", bound: 3 * HOUR },
  fix_capped: { owner: "person", bound: null, recheck: HOUR },
  fix_backoff: { owner: "engineer", bound: 3 * HOUR },
  intent_unverified: { owner: "person", bound: null, hold: true },
  updating: { owner: "github", bound: HOUR },
  update_refused: { owner: "person", bound: null, hold: true },
  carry_person: { owner: "person", bound: null },
  reapprove: { owner: "person", bound: null, hold: true, quiet: true },
  checker: { owner: "checker", bound: HOUR },
  title: { owner: "ship", bound: HOUR },
  rerun: { owner: "github", bound: HOUR },
  capped: { owner: "person", bound: null, hold: true, cap: true },
  threads_uncovered: { owner: "person", bound: null, hold: true },
  threads_unresolvable: { owner: "person", bound: null, hold: true },
  resolving: { owner: "ship", bound: HOUR },
  checks_unread: { owner: "github", bound: HOUR, recheck: SOON },
  checks_running: { owner: "github", bound: 2 * HOUR, recheck: SOON },
  red_uncovered: { owner: "person", bound: null, hold: true },
  required_missing: { owner: "person", bound: null, hold: true },
  approval: { owner: "person", bound: null },
  approving: { owner: "ship", bound: HOUR },
  app_cannot_approve: { owner: "person", bound: null, hold: true, quiet: true },
  verdict_fail: { owner: "person", bound: null, hold: true, quiet: true },
  verdict_wait: { owner: "github", bound: HOUR, recheck: SOON },
  merge_left: { owner: "person", bound: null },
  merging: { owner: "github", bound: HOUR },
  merge_refused: { owner: "person", bound: null },
  settling: { owner: "github", bound: 15 * MIN },
  carry_unread: { owner: "checker", bound: HOUR },
  repair: { owner: "ship", bound: HOUR },
  repair_held: { owner: "person", bound: null, hold: true },
  publish_refused: { owner: "person", bound: null, hold: true },
} as const satisfies Record<string, { owner: Owner; bound: number | null; hold?: true; quiet?: true; cap?: true; recheck?: number }>;
export type WaitCode = keyof typeof WAITS;
/** A stored wait code, read back (a code no longer in the table reads as none). */
export const isWaitCode = (v: unknown): v is WaitCode => typeof v === "string" && Object.hasOwn(WAITS, v);
export const waitOf = (code: WaitCode): { owner: Owner; bound: number | null; hold?: true; quiet?: true; cap?: true; recheck?: number } => {
  const w: { owner: Owner; bound: number | null; hold?: true; quiet?: true; cap?: true; recheck?: number } = WAITS[code];
  return w.owner === "person" ? { ...w, recheck: w.recheck ?? PERSON_RECHECK } : w;
};

export type Decision =
  // `in`: how long until a round is worth running again (a time-based wait's exact remainder); absent, the wait's bound or recheck (round.ts `WAITS`).
  | { kind: "wait"; code: WaitCode; why: string; in?: number }
  | { kind: "done" }
  // `retry`: how many fixes covering this were asked at this head and ended with nothing pushed (each filing gets its own marker).
  | { kind: "fix"; fixes: Fix[]; retry: number }
  // The retry did not carry the approval: dismiss what could not be carried and ask a person to look again.
  | { kind: "reapprove" }
  // The review threads still open (a repo may require them resolved): by the root comment each resolve names.
  | { kind: "resolve"; threads: number[]; then?: { code: WaitCode; why: string } }
  // `then`: the wait the ask starts (kept across its re-asks, so a wait that never ends still reaches its bound).
  | { kind: "ask"; ask: Ask; title?: string; then?: { code: WaitCode; why: string } }
  | { kind: "merge" };

/** A re-run is given this long to start before the head's red is judged again. */
const RERUN_GRACE_MS = 3 * MIN;
/** Checks still running this long after the head arrived may be wedged (a job finished, its check never caught up). */
const WEDGE_MS = 20 * MIN;
/** How long one asked write (a branch update, a resolve, the re-run of wedged jobs) has to show before it is asked again. */
const LAND_MS = 10 * MIN;
/** How long a head made by a conflict fix waits on the repo's regenerating workflow before a person is told. */
const REGEN_HOLD_MS = 30 * MIN;
/** How long after a merge at a head was refused (by GitHub, or not sent by its own recheck), or GitHub read it not yet mergeable, it
 *  is asked or read again: doubling from a minute with each ask at that head, at most an hour. A refusal is often GitHub's merge
 *  state catching up after the base moved, or two merges landing at once: the next ask a minute later merges it. */
export const refusedWait = (asks: number): number => Math.min(MIN * 2 ** Math.min(Math.max(asks - 1, 0), 6), HOUR);
/** The wait before the n-th ask again of something that did not land or did nothing (a write, a fix): doubling from ten minutes, at most two hours. Never capped (owner): a stuck one is reported, not stopped. */
export const backoff = (n: number): number => Math.min(10 * MIN * 2 ** Math.max(0, n - 1), 2 * HOUR);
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
export function wantedAll(s: Settings, f: Facts, b: Pick<Book, "carry" | "carryHead" | "threads" | "intentBroken">): Fix[] {
  const out: Fix[] = [];
  if (f.dirty && s.fix.includes("conflicts")) out.push("conflicts");
  // A conflict fix whose merge undid the PR's own change: asked again with what it undid, never landed as is.
  else if (b.intentBroken !== null && s.fix.includes("conflicts")) out.push("intent");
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
const wait = (code: WaitCode, why: string, inMs?: number): Decision => ({ kind: "wait", code, why, ...(inMs !== undefined ? { in: Math.max(0, inMs) } : {}) });

/** A code-made write asked at this head is waited for (doubling after each ask), then asked again while the facts still want it. */
function again(b: Book, ask: Asked, d: Extract<Decision, { kind: "ask" | "resolve" }>, code: WaitCode, waiting: string, least = 0): Decision {
  const ago = b.asked[ask];
  const asking = { ...d, then: { code, why: waiting } };
  if (ago === undefined) return asking;
  const left = Math.max(least, backoff(b.tries[ask] ?? 1)) - ago;
  return left > 0 ? wait(code, waiting, left) : asking;
}

/** How many CI, conflict or intent fixes may end at one head with nothing pushed before Ship hands the PR to a person, whatever
 *  the repo's caps (a null cap is unlimited rounds, not unlimited rounds that produce nothing). A new head starts it again. */
const MAX_EMPTY_FIXES = 5;
const emptied = (b: Pick<Book, "fixEnded">, fixes: Fix[]) => b.fixEnded !== null && b.fixEnded.counted >= MAX_EMPTY_FIXES && counted(fixes);

/** The fix kinds the repo's caps and the empty-fix bound cover: findings are never capped (owner, 11-22 and 12-10). */
export const CAPPED_FIXES: Fix[] = ["ci", "conflicts", "intent"];
const cappedKind = (k: Fix) => CAPPED_FIXES.includes(k);
/** The publish refusals that name a repository rule (signed commits, a protected branch): a person pushes, never a retry. */
export const RULE_REFUSALS = ["signed_commits", "repository_rule"];

/** The repo's caps, which bound only CI, conflict and intent fixes: findings are never capped. */
function capped(s: Settings, b: Book, fixes: Fix[]): string | undefined {
  if (!fixes.some(cappedKind)) return undefined;
  if (emptied(b, fixes)) return `the Engineer's fix ended ${b.fixEnded?.counted} times at this head without a new commit`;
  if (over(s.caps.rounds, b.rounds)) return `the round cap (${s.caps.rounds}) is reached`;
  if (over(s.caps.wakes_per_head, b.wakes)) return `the fixes asked at this head reached the cap (${s.caps.wakes_per_head})`;
  if (fixes.includes("ci") && over(s.caps.ci_rounds, b.ciRounds)) return `the CI fix rounds reached the cap (${s.caps.ci_rounds})`;
  return undefined;
}

/** Whether a fix set counts toward the caps and the empty-fix bound (it holds CI, conflict or intent work). */
export const counted = (fixes: Fix[]) => fixes.some(cappedKind);

export function decide(s: Settings, b: Book & { stopped: boolean }, f: Facts, paused: boolean): Decision {
  if (f.state !== "open") return { kind: "done" };
  if (paused) return wait("paused", "ship is paused");
  if (!s.enabled) return wait("off", "ship is off for this repo");
  if (b.stopped || f.draft || f.labels.some((l) => isStopLabel(l, s))) return wait("stopped", "stopped: a draft or the stop label");
  // A fork's commit Ship can't vouch for: only a fresh hand-off takes the PR on.
  if (b.needsHandoff) return wait("fork_handoff", b.needsHandoff);
  // The App's approval of an earlier commit may still count for GitHub's rules (whoever merges): dismissed first, whatever else is
  // being waited for, and before the PR is approved afresh or merges.
  if (f.staleApproval) return again(b, "unapprove", { kind: "ask", ask: "unapprove" }, "unapprove", "the App's earlier approval is being dismissed");
  // A fork's code is a stranger's: code review reviews it before Ship does anything else with it (the review is asked at the head, and
  // its call must have delivered).
  if (b.fork && !b.landed.fork_review) return again(b, "fork_review", { kind: "ask", ask: "fork_review" }, "fork_review", "waiting for code review's review of the fork");
  // A stacked PR whose parent merged moves onto the default branch, then takes it in: its diff was reviewed against the old base.
  if (f.retarget) return again(b, "retarget", { kind: "ask", ask: "retarget" }, "retarget", "moving onto the default branch");
  // A head made by a conflict fix waits for the workflow that makes the generated paths again; a person looks if that never comes.
  if (b.regen?.run === "failed") return wait("regen_failed", `the ${b.regen.workflow} workflow failed to regenerate the files`);
  if (b.regen && b.regen.run !== "done") return b.regen.ageMs >= REGEN_HOLD_MS ? wait("regen_late", `the ${b.regen.workflow} workflow did not regenerate the files within 30 minutes`) : wait("regen", `waiting for ${b.regen.workflow} to regenerate the files`, REGEN_HOLD_MS - b.regen.ageMs);
  // Ship pushes nothing to a fork's branch (no fix, no update): what a fork's PR needs there is a person's. A branch update GitHub
  // refused at this head is a person's too; one that did not bring the base in is asked again.
  const update = (why: string): Decision =>
    b.fork ? wait("fork_behind", `${why}, and Ship doesn't push to a fork`) : b.refusedAsk.update ? wait("update_refused", b.refusedAsk.update) : again(b, "update", { kind: "ask", ask: "update" }, "updating", "the branch is being updated");
  // A fix task still open holds every branch update until it ends: its push may still change this head (a retarget's included).
  if (b.busy?.kind === "working") return wait("fix_working", "a fix task is still at work", b.busy.leftMs);
  if (b.busy?.kind === "queued") return wait("fix_queued", "a fix task is waiting for its run to start", b.busy.leftMs);
  if (b.busy?.kind === "settling") return wait("fix_settling", "a fix task's run ended; it may still push", b.busy.leftMs);
  if (b.busy?.kind === "capped") return wait("fix_capped", "a fix task is parked at its spend cap and runs again once there is room");
  // Nothing moves on the head it was retargeted at: the update's new head (or GitHub's word that there is nothing to bring in,
  // work.ts `onOutcome`) ends the wait.
  if (b.retargeted) return update("it must take the default branch in");
  if (b.intentUnverified) return wait("intent_unverified", b.intentUnverified);
  const fixes = wantedAll(s, f, b);
  const fix = fixes[0];
  // A fix whose publish GitHub refused on a repository rule (signed commits, a protected branch) cannot land from the
  // Engineer: hold for a person with GitHub's reason at this head, never ask again until a new head (or a hand-off).
  if (fix && b.publishRefused && RULE_REFUSALS.includes(b.publishRefused.code)) return wait("publish_refused", `GitHub refused the fix's publish: ${b.publishRefused.reason}`);
  // A fix asked at this head that ended with nothing pushed is asked again, after a wait that doubles each time.
  // Once the empty-fix bound holds the capped work back, only the other work's own ended tasks set the wait.
  if (fix && b.fixEnded) {
    const held = emptied(b, fixes);
    const eligible = held ? fixes.filter((k) => !cappedKind(k)) : fixes;
    const ended = held ? b.fixEnded.rest : b.fixEnded;
    const left = ended ? backoff(ended.n) - ended.agoMs : 0;
    if (left > 0 && eligible.length) return wait("fix_backoff", `the ${eligible.join(" and ")} fix ended without a new commit: it is asked again`, left);
  }
  // The retry did not carry the approval (a later head fails again): the approvals it could not carry are dismissed once and a
  // person's fresh review is awaited.
  // A dismissal that did not land (refused, or never answered) is asked again after a wait that doubles.
  if (!fix && f.holds === "fail" && b.carry === "substantive" && b.carryHead !== null) {
    const ago = b.asked.dismiss;
    const left = ago === undefined ? 0 : b.landed.dismiss ? Infinity : backoff(b.tries.dismiss ?? 1) - ago;
    return left <= 0 ? { kind: "reapprove" } : wait("reapprove", "the approval check could not carry the earlier approval to this head, so a person's fresh review is asked", Number.isFinite(left) ? left : undefined);
  }
  // The approval check is the checker's or a person's to finish, not Ship's: no re-run, no fix.
  if (!fix && f.holds === "fail") return b.carry === "approval" ? wait("approval", "waiting for a person's approval") : b.carry === "changes" ? wait("carry_person", "a reviewer asked for changes: a person's approval is awaited") : wait("checker", "the approval checker is judging this head");
  if (fix === "ci") {
    const title = f.checks.failing.every((n) => n.toLowerCase() === TITLE_CHECK) ? conventionalTitle(f.title) : undefined;
    if (title) return again(b, "title", { kind: "ask", ask: "title", title }, "title", "the title was fixed; its check runs again");
    if (f.behind) return update("it is behind its base");
    if (b.asked.rerun === undefined) return { kind: "ask", ask: "rerun" };
    if (b.asked.rerun < RERUN_GRACE_MS) return wait("rerun", "the red checks are being re-run", RERUN_GRACE_MS - b.asked.rerun);
  }
  if (fix) {
    // The push gate can't verify an Engineer's push onto a fork's branch yet: a fork's fix is a person's.
    if (b.fork) return wait("fork_fix", `it needs a ${fixes.join(" and ")} fix, and Ship can't push fixes to a fork`);
    const cap = capped(s, b, fixes);
    if (!cap) return { kind: "fix", fixes, retry: b.fixEnded?.n ?? 0 };
    // The cap stops only the capped work: the rest of what is wanted is still fixed.
    const rest = fixes.filter((k) => !cappedKind(k));
    return rest.length ? { kind: "fix", fixes: rest, retry: b.fixEnded?.n ?? 0 } : wait("capped", cap);
  }
  // Review threads still open (a repo may require them resolved to merge): those a task answered at an earlier head are resolved,
  // asked again while they stay open; one this repo's fixes don't cover, or none the token may resolve, is a person's.
  if (f.threads.length) {
    const here = b.threads.here;
    if (here && f.threads.some((t) => here.ids.includes(t.comment))) return wait("fix_working", "waiting for the review fix");
    const mine = f.threads.filter((t) => b.threads.before.includes(t.comment));
    if (!mine.length) return wait("threads_uncovered", "review threads are open and this repo's fixes don't cover them");
    const can = mine.filter((t) => t.canResolve);
    if (!can.length) return wait("threads_unresolvable", "a review thread is open and Ship can't resolve it: a person resolves it");
    return again(b, "resolve", { kind: "resolve", threads: can.map((t) => t.comment) }, "resolving", "the review threads are being resolved");
  }
  if (!f.checks.complete) return wait("checks_unread", "its checks could not all be read");
  // A required check the head's workflow does not produce (EXPECTED) never finishes there: bring in the base's workflow with a branch update, never re-run a run that does not exist.
  if (f.checks.missing.length > 0) {
    const n = f.checks.missing.length;
    // A non-gating job may still be what posts the required aggregate check: wait while the head is inside the wedge window, never
    // update under a live run. Past it the pending check is presumed stuck, so the base is brought in (or a person holds) rather
    // than waiting on it for ever.
    if (b.headAgeMs < WEDGE_MS) return wait("checks_running", "checks are still running", WEDGE_MS - b.headAgeMs);
    if (b.fork) return wait("fork_behind", `${n} required check(s) are not produced by this head's workflow, and Ship doesn't push to a fork`);
    const why = `${n} required check(s) are not produced by this head's workflow: the base is being brought in`;
    // Once the base moves, the update asked at the old tip may now bring in the workflow that supplies the check: a refusal there
    // does not hold the new base.
    const moved = f.baseSha !== "" && b.updateBase !== f.baseSha;
    if (b.refusedAsk.update && !moved) return wait("update_refused", b.refusedAsk.update);
    if (b.asked.update === undefined || moved) return { kind: "ask", ask: "update", then: { code: "updating", why } };
    const ago = b.asked.update;
    if (ago < LAND_MS) return wait("updating", why, LAND_MS - ago);
    return wait("required_missing", `${n} required check(s) have not reported on its head and no run can produce them: a new commit whose workflow defines them, or a base whose workflow does, resumes it`);
  }
  if (f.checks.state === "pending") {
    // Checks still running long after the head arrived may be wedged: their stuck jobs are re-run, again while they stay stuck.
    if (b.headAgeMs < WEDGE_MS) return wait("checks_running", "checks are still running", WEDGE_MS - b.headAgeMs);
    return again(b, "unwedge", { kind: "ask", ask: "unwedge" }, "checks_running", "checks are still running", WEDGE_MS);
  }
  if (f.checks.state !== "green") return wait("red_uncovered", "a check is red and this repo's fixes don't cover it");
  // Behind a branch that requires up-to-date PRs, or a repo that keeps every PR current: GitHub's update branch.
  if (f.behind) return update("it is behind its base");
  // After a person approved, no optional update: each push cancels an approval a repo's rules may count.
  if (s.rebase === "behind" && !f.approved && !b.fork && b.asked.update === undefined) return { kind: "ask", ask: "update" };
  // Everything passes and the branch rules ask for an approving review: the GitHub App's approval where the tier's `approve` is `on`
  // (`observe` only says it would), else a person's.
  if (f.needsApproval) {
    const approve = f.tier ? s.by_tier[f.tier].approve : "off";
    // The App's own approval is on this head and the rules still ask for a review: another reviewer's, not a second one of ours.
    if (f.appApproved) return wait("approval", "the App approved this head, and the branch rules still need another approving review from a person");
    // GitHub has not worked out its merge state (a code-owner request on an UNKNOWN read): wait on a person, never post the App's
    // approval on a head it may still call DIRTY. The next read that confirms the rule (BLOCKED) lets the tier's approval go.
    if (!f.appMayApprove) return wait("approval", f.verdict.why || "waiting for a person's approving review");
    if (approve === "off") return wait("approval", "waiting for a person's approving review");
    if (approve === "observe") return wait("approval", `tier \`${String(f.tier)}\`: the App would approve here (approve is observe), so a person's review is awaited`);
    // The App opened this PR (a fleet task's, or the kernel's for the owner's app code) and authored it: GitHub refuses a
    // self-approval, so hold it for a person without sending a call whose expected refusal would file a dead event.
    // A task's PR opened with the owner's token is a person's, and the App's approval of it is not refused.
    if ((f.task !== null || f.published) && f.authorBot) return wait("app_cannot_approve", "the GitHub App can't approve it (the GitHub App opened it): a person approves it");
    // The App can't approve here (not installed with pull requests write): a person approves.
    if (b.refusedAsk.approve) return wait("app_cannot_approve", b.refusedAsk.approve);
    return again(b, "approve", { kind: "ask", ask: "approve" }, "approving", "the App's approval was asked for at this head");
  }
  // The code host's own verdict (checks, code review, receipts, the merge queue) comes first: a merge is asked only when it says merge.
  // One it says needs something done (a branch rule, a change request, a skipped scan) is a person's, said on the PR; the round reads
  // it again, so a rule lifted at the same head merges.
  if (!f.ready && f.verdict.do === "fail") return wait("verdict_fail", `the code host won't merge it: ${f.verdict.why || "no reason given"}`);
  // A repo code review doesn't watch has no tier: its own `unwatched` rule says whether Ship merges it.
  const rule = f.tier ? s.by_tier[f.tier].merge : s.unwatched.merge;
  // Everything Ship judges passes and GitHub has not said it can merge yet (its merge state is stale after the base moved): read
  // again on the merge's backoff (sooner when the default branch moves), never held; a read that finds it ready merges at once.
  if (!f.ready && f.settling && rule === "ready") {
    const why = `GitHub has not said it can merge yet${f.verdict.why ? `: ${f.verdict.why}` : ""}`;
    const ago = b.asked.settle;
    const left = ago === undefined ? 0 : refusedWait(b.tries.settle ?? 1) - ago;
    return left > 0 ? wait("settling", why, left) : { kind: "ask", ask: "settle", then: { code: "settling", why } };
  }
  if (!f.ready) return wait("verdict_wait", `waiting for the code host's merge verdict${f.verdict.why ? `: ${f.verdict.why}` : ""}`);
  if (rule !== "ready") return wait("merge_left", "this repo's settings leave the merge to a person");
  // GitHub's no to a merge may lift with no new commit (its merge state caught up, another merge landed first, an App permission
  // granted, a rule changed): asked again on a backoff, or sooner when the default branch moves.
  const refusedFor = refusedWait(b.mergeAsks);
  if (b.refused && b.refused.agoMs < refusedFor) return wait("merge_refused", `GitHub refused the merge: ${b.refused.why}`, refusedFor - b.refused.agoMs);
  if (b.mergeAsked?.head === f.head) {
    const left = backoff(b.mergeAsks) - b.mergeAsked.agoMs;
    if (left > 0) return wait("merging", "the merge was asked for at this head", left);
  }
  return { kind: "merge" };
}

// A held or paused status: the next round that works the PR again says so with the hand-off line.
export const HELD = "Ship stopped working on this pull request: ";
export const PAUSED = "Ship is paused on this pull request (a draft or the stop label). Take it off to resume.";

/** The status note a person reads on the PR, in fixed words: what Ship is doing, coarsely, so it changes only with the state. */
/** Who a wait waits on, as a status line names them. */
const OWNER_WORDS: Record<Owner, string> = { ship: "its own step", engineer: "the Engineer's fix", github: "GitHub", checker: "the approval check", code_review: "code review", person: "a person" };

export function statusLine(d: Decision | { kind: "adopted"; stopLabel: string } | { kind: "refused"; why: string } | { kind: "late"; owner: Owner; why: string; head: string }): string | undefined {
  switch (d.kind) {
    case "refused":
      return `GitHub refused Ship's merge of this pull request: ${d.why}. Ship asks again soon, then less often (at most hourly).`;
    case "late":
      // The head is named, so a later head's late wait is said again (a note is not repeated word for word).
      return `Ship has waited on ${OWNER_WORDS[d.owner]} longer than expected at ${d.head.slice(0, 7)}: ${d.why}. Ship keeps checking.`;
    case "adopted":
      return `Ship is taking this pull request to merge: it fixes conflicts, red checks and review comments, and merges once everything passes. Add the \`${d.stopLabel}\` label to stop it.`;
    case "merge":
      return "Ship asked to merge this pull request: everything passed at its current head.";
    case "reapprove":
      return "Ship asked for a fresh review of this pull request: the approval check could not carry the earlier approval to its current head. A person's new approval resumes it.";
    case "wait": {
      if (d.code === "stopped") return PAUSED;
      if (d.code === "reapprove") return statusLine({ kind: "reapprove" });
      const w = waitOf(d.code);
      if (!w.hold) return undefined;
      return `${HELD}${d.why}. ${w.cap ? "A person lifts it, or a new hand-off (the `ship` label or `/ship`) resumes it." : d.code === "intent_unverified" ? "A person checks the merge, or a new hand-off (the `ship` label or `/ship`) resumes it." : "A new commit or a new hand-off (the `ship` label or `/ship`) resumes it."}`;
    }
    // The hand-off is acknowledged once (`adopted`); a later fix round has nothing of its own to say, so the last status stands.
    case "fix":
    case "ask":
    case "resolve":
    case "done":
      return undefined;
    default: {
      const never: never = d;
      return never;
    }
  }
}
