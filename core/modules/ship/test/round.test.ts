import { expect, test } from "bun:test";
import type { Facts } from "../src/codehost.ts";
import { backoff, conventionalTitle, decide, refusedWait, statusLine, type Ask, type Book, type Decision, type Fix, type WaitCode } from "../src/round.ts";
import { effective, loosens, PRESETS, type Settings } from "../src/settings.ts";

// One table over the pure round: what each state of a PR (its settings, Ship's rows, what the code host reports) makes Ship do or wait on.
// Each row's expectation is written from the behaviour it names, not computed by the code under test.
const MIN = 60_000;
const settings = (over: Partial<Settings> = {}): Settings => ({ ...structuredClone(PRESETS.cautious), ...over });
const book = (over: Partial<Book & { stopped: boolean }> = {}): Book & { stopped: boolean } => ({
  head: "h1", wakes: 0, rounds: 0, mergeAsked: null, mergeAsks: 0, refused: null, ciRounds: 0, asked: {}, updateBase: null, tries: {}, landed: {}, refusedAsk: {}, retargeted: false,
  fixEnded: null, publishRefused: null, busy: null, carry: null, carryHead: null, intentBroken: null, intentUnverified: null, threads: { before: [], here: null }, fork: false, needsHandoff: null, regen: null, headAgeMs: 0, stopped: false, ...over,
});
const facts = (over: Partial<Facts> = {}): Facts => ({
  state: "open", head: "h1", headRef: "agent/1/x", title: "feat: a change", author: "zed", authorBot: false, draft: false, fork: false, headRepo: "acme/api", canModify: false, labels: [], task: null, published: false,
  ready: true, verdict: { do: "merge", why: "" }, settling: false, base: "main", baseSha: "", needsApproval: false, appMayApprove: true, staleApproval: false, appApproved: false, viaQueue: false, retarget: null, dirty: false,
  behind: false, reviewRequested: false, changesRequested: false, checks: { state: "green", failing: [], complete: true, missing: [], running: false }, tier: "standard", open_findings: 0, member_comments: 0, approved: false, threads: [], holds: "absent", ...over,
});
const red = (...failing: string[]): Facts["checks"] => ({ state: "red", failing, complete: true, missing: [], running: false });
const notReady = (over: Partial<Facts> = {}) => facts({ ready: false, verdict: { do: "wait", why: "" }, ...over });
const thread = (comment: number, canResolve = true) => ({ id: `t${comment}`, comment, path: "a.ts", author: "maya", canResolve });

type Row = { name: string; s?: Settings; b?: Parameters<typeof book>[0]; f?: Facts; paused?: boolean; is: Partial<Decision> & { kind: Decision["kind"] } };
const wait = (code: WaitCode, inMs?: number): Row["is"] => ({ kind: "wait", code, ...(inMs !== undefined ? { in: inMs } : {}) });
const ask = (a: Ask): Row["is"] => ({ kind: "ask", ask: a });
const fix = (fixes: Fix[], retry = 0): Row["is"] => ({ kind: "fix", fixes, retry });

const ROWS: Row[] = [
  // Whether the PR is Ship's to work at all.
  { name: "a merged PR is done", f: facts({ state: "merged" }), is: { kind: "done" } },
  { name: "a closed PR is done, paused or not", f: facts({ state: "closed" }), paused: true, is: { kind: "done" } },
  { name: "the kill switch waits for a person", paused: true, is: wait("paused") },
  { name: "a repo Ship is off for waits for a person", s: settings({ enabled: false }), is: wait("off") },
  { name: "a draft is stopped", f: facts({ draft: true }), is: wait("stopped") },
  { name: "ship:stop stops it", f: facts({ labels: ["ship:stop"] }), is: wait("stopped") },
  { name: "the repo's own stop label stops it, whatever its case", s: settings({ stop_label: "hold-it" }), f: facts({ labels: ["Hold-It"] }), is: wait("stopped") },
  { name: "ship:stop still stops where the repo names another label", s: settings({ stop_label: "hold-it" }), f: facts({ labels: ["ship:stop"] }), is: wait("stopped") },
  { name: "a stopped row stops it", b: { stopped: true }, is: wait("stopped") },
  { name: "an unrelated label stops nothing", f: facts({ labels: ["bug"] }), is: { kind: "merge" } },
  { name: "a fork commit Ship can't vouch for needs a fresh hand-off, before anything else", b: { needsHandoff: "a new outside commit" }, f: facts({ dirty: true }), is: wait("fork_handoff") },

  // The earlier approval, the fork review and the retarget go first.
  { name: "the App's earlier approval is dismissed first, whatever else is wanted", f: facts({ staleApproval: true, dirty: true, checks: red("ci") }), is: ask("unapprove") },
  { name: "a dismissal asked 4 minutes ago is waited for, 6 minutes more", b: { asked: { unapprove: 4 * MIN }, tries: { unapprove: 1 } }, f: facts({ staleApproval: true }), is: wait("unapprove", 6 * MIN) },
  { name: "a dismissal asked 4 minutes ago after two tries is waited for twenty minutes less", b: { asked: { unapprove: 4 * MIN }, tries: { unapprove: 2 } }, f: facts({ staleApproval: true }), is: wait("unapprove", 16 * MIN) },
  { name: "a dismissal whose wait has passed is asked again", b: { asked: { unapprove: 11 * MIN }, tries: { unapprove: 1 } }, f: facts({ staleApproval: true }), is: ask("unapprove") },
  { name: "a fork's PR is reviewed by code review before anything else", b: { fork: true }, f: facts({ fork: true, dirty: true }), is: ask("fork_review") },
  { name: "a fork review asked a minute ago that did not land is waited for", b: { fork: true, asked: { fork_review: MIN }, tries: { fork_review: 1 } }, f: facts({ fork: true }), is: wait("fork_review", 9 * MIN) },
  { name: "a fork whose review landed goes on to the merge", b: { fork: true, landed: { fork_review: true } }, f: facts({ fork: true }), is: { kind: "merge" } },
  { name: "a stacked PR whose parent merged is moved onto the default branch", f: facts({ retarget: "main" }), is: ask("retarget") },
  { name: "a retarget asked 2 minutes ago is waited for", b: { asked: { retarget: 2 * MIN }, tries: { retarget: 1 } }, f: facts({ retarget: "main" }), is: wait("retarget", 8 * MIN) },

  // A head made by a conflict fix waits for the repo's regenerating workflow.
  { name: "a regenerating workflow that failed is a person's", b: { regen: { workflow: "gen.yml", run: "failed", ageMs: MIN } }, is: wait("regen_failed") },
  { name: "a regenerating workflow still running waits for the rest of the half hour", b: { regen: { workflow: "gen.yml", run: "running", ageMs: 10 * MIN } }, is: wait("regen", 20 * MIN) },
  { name: "a regenerating workflow that never ran in half an hour is a person's", b: { regen: { workflow: "gen.yml", run: "none", ageMs: 31 * MIN } }, is: wait("regen_late") },
  { name: "a regenerating workflow that is done lets the round go on", b: { regen: { workflow: "gen.yml", run: "done", ageMs: 31 * MIN } }, is: { kind: "merge" } },

  // A fix task still open holds everything, even a branch update.
  { name: "a fix at work holds the PR for what is left of its grace", b: { busy: { kind: "working", leftMs: 5 * MIN } }, f: facts({ dirty: true, behind: true }), is: wait("fix_working", 5 * MIN) },
  { name: "a fix not started yet holds the PR", b: { busy: { kind: "queued", leftMs: 7 * MIN } }, is: wait("fix_queued", 7 * MIN) },
  { name: "a fix whose run ended may still push", b: { busy: { kind: "settling", leftMs: 3 * MIN } }, is: wait("fix_settling", 3 * MIN) },
  { name: "a fix parked at its spend cap is a person's to lift", b: { busy: { kind: "capped" } }, is: wait("fix_capped") },
  { name: "a retargeted PR waits for a fix at work instead of updating the branch under it", b: { retargeted: true, busy: { kind: "working" } }, is: wait("fix_working") },

  // The branch update: a retargeted PR, a behind one, a fork's, a refused one.
  { name: "a retargeted PR takes the default branch in once", b: { retargeted: true }, is: ask("update") },
  { name: "a retargeted fork's PR is a person's: Ship pushes nothing to a fork", b: { retargeted: true, fork: true, landed: { fork_review: true } }, f: facts({ fork: true }), is: wait("fork_behind") },
  { name: "a branch update GitHub refused is a person's", b: { retargeted: true, refusedAsk: { update: "not allowed" } }, is: wait("update_refused") },
  { name: "a retargeted update asked 2 minutes ago that did not land is waited for", b: { retargeted: true, asked: { update: 2 * MIN }, tries: { update: 1 } }, is: wait("updating", 8 * MIN) },
  { name: "a green PR that is behind its base is updated", f: facts({ behind: true }), is: ask("update") },
  { name: "a behind PR whose update did not land is asked again after the doubling wait", b: { asked: { update: 21 * MIN }, tries: { update: 2 } }, f: facts({ behind: true }), is: ask("update") },
  { name: "a behind fork PR is a person's", b: { fork: true, landed: { fork_review: true } }, f: facts({ fork: true, behind: true }), is: wait("fork_behind") },
  { name: "the rebase setting `behind` updates a PR nobody approved, once", s: settings({ rebase: "behind" }), is: ask("update") },
  { name: "the rebase setting `behind` leaves a person-approved PR alone", s: settings({ rebase: "behind" }), f: facts({ approved: true }), is: { kind: "merge" } },
  { name: "the rebase setting `behind` does not update again at a head it already did", s: settings({ rebase: "behind" }), b: { asked: { update: 30 * MIN } }, is: { kind: "merge" } },
  { name: "the rebase setting `behind` never updates a fork", s: settings({ rebase: "behind" }), b: { fork: true, landed: { fork_review: true } }, f: facts({ fork: true }), is: { kind: "merge" } },

  // Conflicts, red checks, comments and findings go to the Engineer.
  { name: "a conflict is the Engineer's", f: facts({ dirty: true }), is: fix(["conflicts"]) },
  { name: "a conflict whose fix is not in the repo's fixes is not asked", s: settings({ fix: ["ci"] }), f: facts({ dirty: true }), is: { kind: "merge" } },
  { name: "a conflict hides red checks, and checks hide comments: one task with everything, in that order", f: facts({ dirty: true, checks: red("ci"), member_comments: 2 }), b: { asked: { rerun: 5 * MIN } }, is: fix(["conflicts", "ci", "review"]) },
  { name: "a conflict fix that undid the PR's change is asked again with what it undid", b: { intentBroken: "a.ts" }, is: fix(["intent"]) },
  { name: "a conflict merge whose intent could not be checked holds the PR for a person", b: { intentUnverified: "the conflict merge could not be verified" }, is: wait("intent_unverified") },
  { name: "members' comments are a review fix", f: facts({ member_comments: 1 }), is: fix(["review"]) },
  { name: "code review's findings are a review fix", f: facts({ open_findings: 1 }), is: fix(["review"]) },
  { name: "an open thread no task was asked to answer is a review fix", f: facts({ threads: [thread(9)] }), is: fix(["review"]) },
  { name: "findings are asked of the Engineer even under a repo's whole cap", s: settings({ caps: { wakes_per_head: 0, ci_rounds: 0, rounds: 0 } }), f: facts({ open_findings: 1 }), is: fix(["review"]) },
  { name: "a fix that ended with nothing pushed is asked again once its wait is over", b: { fixEnded: { n: 1, counted: 1, agoMs: 11 * MIN, rest: null } }, f: facts({ dirty: true }), is: fix(["conflicts"], 1) },
  { name: "a fix that ended with nothing pushed 4 minutes ago waits 6 more", b: { fixEnded: { n: 1, counted: 1, agoMs: 4 * MIN, rest: null } }, f: facts({ dirty: true }), is: wait("fix_backoff", 6 * MIN) },
  { name: "the second ended fix doubles the wait", b: { fixEnded: { n: 2, counted: 2, agoMs: 4 * MIN, rest: null } }, f: facts({ dirty: true }), is: wait("fix_backoff", 16 * MIN) },
  { name: "a conflict fix that ended 5 times with nothing pushed is a person's, under any cap", s: settings({ caps: { wakes_per_head: null, ci_rounds: null, rounds: null } }), b: { fixEnded: { n: 5, counted: 5, agoMs: 4 * MIN, rest: null } }, f: facts({ dirty: true }), is: wait("capped") },
  { name: "four ended conflict fixes are still asked again", s: settings({ caps: { wakes_per_head: null, ci_rounds: null, rounds: null } }), b: { fixEnded: { n: 4, counted: 4, agoMs: 4 * MIN, rest: null } }, f: facts({ dirty: true }), is: wait("fix_backoff", 76 * MIN) },
  { name: "an intent fix that ended 5 times with nothing pushed is a person's, under any cap", s: settings({ caps: { wakes_per_head: null, ci_rounds: null, rounds: null } }), b: { intentBroken: "a.ts", fixEnded: { n: 5, counted: 5, agoMs: 4 * MIN, rest: null } }, f: facts(), is: wait("capped") },
  { name: "four ended intent fixes are still asked again", s: settings({ caps: { wakes_per_head: null, ci_rounds: null, rounds: null } }), b: { intentBroken: "a.ts", fixEnded: { n: 4, counted: 4, agoMs: 4 * MIN, rest: null } }, f: facts(), is: wait("fix_backoff", 76 * MIN) },
  { name: "with the intent work held and no review task ended, the review fix is asked at once", s: settings({ caps: { wakes_per_head: null, ci_rounds: null, rounds: null } }), b: { intentBroken: "a.ts", fixEnded: { n: 5, counted: 5, agoMs: 4 * MIN, rest: null } }, f: facts({ member_comments: 1 }), is: fix(["review"], 5) },
  { name: "review-only tasks that ended do not spend the CI, conflict and intent budget", s: settings({ caps: { wakes_per_head: null, ci_rounds: null, rounds: null } }), b: { fixEnded: { n: 5, counted: 0, agoMs: 120 * MIN, rest: null } }, f: facts({ dirty: true, open_findings: 1 }), is: fix(["conflicts", "review"], 5) },
  { name: "with the conflict work held and no review task ended, the review fix is asked at once", s: settings({ caps: { wakes_per_head: null, ci_rounds: null, rounds: null } }), b: { fixEnded: { n: 5, counted: 5, agoMs: 4 * MIN, rest: null } }, f: facts({ dirty: true, open_findings: 1 }), is: fix(["review"], 5) },
  { name: "with the conflict work held, the review fix that stays waits out its own ended tasks' backoff", s: settings({ caps: { wakes_per_head: null, ci_rounds: null, rounds: null } }), b: { fixEnded: { n: 6, counted: 5, agoMs: 4 * MIN, rest: { n: 1, agoMs: 4 * MIN } } }, f: facts({ dirty: true, open_findings: 1 }), is: wait("fix_backoff", 6 * MIN) },
  { name: "a review fix that ended many times is still asked again (findings are never capped)", b: { fixEnded: { n: 9, counted: 9, agoMs: 4 * MIN, rest: null } }, f: facts({ open_findings: 1 }), is: wait("fix_backoff", 116 * MIN) },
  // A publish GitHub refused on a repository rule (signed commits, a protected branch) holds the PR for a person, whatever the fix kind.
  { name: "a repository-rule publish refusal holds a conflict fix for a person", b: { publishRefused: { code: "signed_commits", reason: "the repository requires signed commits" } }, f: facts({ dirty: true }), is: wait("publish_refused") },
  { name: "a repository-rule publish refusal holds a CI fix for a person", b: { publishRefused: { code: "signed_commits", reason: "the repository requires signed commits" } }, f: facts({ checks: red("ci") }), is: wait("publish_refused") },
  { name: "a repository-rule publish refusal holds a review fix for a person", b: { publishRefused: { code: "repository_rule", reason: "GH013" } }, f: facts({ open_findings: 1 }), is: wait("publish_refused") },
  { name: "a repository-rule publish refusal holds an intent fix for a person", b: { publishRefused: { code: "repository_rule", reason: "GH013" }, intentBroken: "a.ts" }, f: facts(), is: wait("publish_refused") },
  { name: "a repository-rule publish refusal holds a carry fix for a person", b: { publishRefused: { code: "signed_commits", reason: "signed commits" }, carry: "substantive", carryHead: "h1" }, f: facts({ holds: "fail" }), is: wait("publish_refused") },
  { name: "a moved-branch publish refusal still asks the fix again", b: { publishRefused: { code: "branch_moved", reason: "the branch moved" } }, f: facts({ dirty: true }), is: fix(["conflicts"]) },
  { name: "a transient publish refusal still asks the fix again", b: { publishRefused: { code: "rejected", reason: "502" } }, f: facts({ checks: red("ci") }), is: ask("rerun") },
  { name: "a fork's fix is a person's: no push can be verified there", b: { fork: true, landed: { fork_review: true } }, f: facts({ fork: true, dirty: true }), is: wait("fork_fix") },

  // Caps bound CI, conflict and intent fixes only.
  { name: "the round cap holds a conflict for a person", s: settings({ caps: { wakes_per_head: 3, ci_rounds: 3, rounds: 30 } }), b: { rounds: 30 }, f: facts({ dirty: true }), is: wait("capped") },
  { name: "the round cap holds an intent fix for a person", s: settings({ caps: { wakes_per_head: 3, ci_rounds: 3, rounds: 30 } }), b: { rounds: 30, intentBroken: "a.ts" }, f: facts(), is: wait("capped") },
  { name: "the fixes-per-head cap holds an intent fix for a person", b: { wakes: 3, intentBroken: "a.ts" }, f: facts(), is: wait("capped") },
  { name: "a capped intent still lets the review fix through", b: { rounds: 30, intentBroken: "a.ts" }, f: facts({ member_comments: 1 }), is: fix(["review"]) },
  { name: "the fixes-per-head cap holds a CI fix for a person", b: { wakes: 3, asked: { rerun: 4 * MIN } }, f: facts({ checks: red("ci") }), is: wait("capped") },
  { name: "the CI-round cap holds a CI fix but not a conflict fix", b: { ciRounds: 3, wakes: 1 }, f: facts({ dirty: true, checks: red("ci") }), is: wait("capped") },
  { name: "the CI-round cap leaves a conflict alone", b: { ciRounds: 3, wakes: 1 }, f: facts({ dirty: true }), is: fix(["conflicts"]) },
  { name: "a capped conflict still lets the review fix through", b: { rounds: 30 }, f: facts({ dirty: true, member_comments: 1 }), is: fix(["review"]) },
  { name: "a null cap is unlimited", s: settings({ caps: { wakes_per_head: null, ci_rounds: null, rounds: null } }), b: { rounds: 500, wakes: 500, ciRounds: 500 }, f: facts({ dirty: true }), is: fix(["conflicts"]) },

  // Red checks: the title, a re-run, then the Engineer.
  { name: "a red title check alone is fixed in place with a conventional title", f: facts({ title: "Add export", checks: red("title") }), is: { kind: "ask", ask: "title", title: "chore: Add export" } },
  { name: "a red title check on a title that already fits goes to the re-run", f: facts({ title: "feat: add export", checks: red("title") }), is: ask("rerun") },
  { name: "a red check beside the title check is no title fix", f: facts({ title: "Add export", checks: red("title", "ci") }), is: ask("rerun") },
  { name: "a red PR that is behind is updated before anything is re-run", f: facts({ behind: true, checks: red("ci") }), is: ask("update") },
  { name: "red checks are re-run once at a head", f: facts({ checks: red("ci") }), is: ask("rerun") },
  { name: "a re-run asked a minute ago has two minutes of grace left", b: { asked: { rerun: MIN } }, f: facts({ checks: red("ci") }), is: wait("rerun", 2 * MIN) },
  { name: "red after the re-run's grace goes to the Engineer", b: { asked: { rerun: 4 * MIN } }, f: facts({ checks: red("ci") }), is: fix(["ci"]) },
  { name: "red checks the repo's fixes don't cover are a person's", s: settings({ fix: ["conflicts"] }), f: facts({ checks: red("ci") }), is: wait("red_uncovered") },
  { name: "an unread part of the check list judges nothing: no re-run, no fix", f: facts({ checks: { state: "red", failing: ["ci"], complete: false, missing: [], running: false } }), is: wait("checks_unread") },

  // The approval check.
  { name: "a substantive change the approval check could not carry gets one smaller retry", b: { carry: "substantive" }, f: facts({ holds: "fail" }), is: fix(["carry"]) },
  { name: "a later head that fails again after the retry is dismissed and a person asked", b: { carry: "substantive", carryHead: "h0" }, f: facts({ holds: "fail" }), is: { kind: "reapprove" } },
  { name: "a dismissal that landed is not asked again", b: { carry: "substantive", carryHead: "h0", asked: { dismiss: MIN }, landed: { dismiss: true } }, f: facts({ holds: "fail" }), is: wait("reapprove") },
  { name: "a dismissal that did not land is asked again after its wait", b: { carry: "substantive", carryHead: "h0", asked: { dismiss: 4 * MIN }, tries: { dismiss: 1 } }, f: facts({ holds: "fail" }), is: wait("reapprove", 6 * MIN) },
  { name: "a failing check that needs a person's approval waits for it, with no CI work", b: { carry: "approval" }, f: facts({ holds: "fail" }), is: wait("approval") },
  { name: "a failing check where a reviewer asked for changes waits for a person", b: { carry: "changes" }, f: facts({ holds: "fail" }), is: wait("carry_person") },
  { name: "a failing check the checker is still judging is the checker's", b: { carry: "outage" }, f: facts({ holds: "fail" }), is: wait("checker") },
  { name: "a failing check with no answer is the checker's", f: facts({ holds: "fail" }), is: wait("checker") },
  { name: "a passing, pending or absent approval check is no work", f: facts({ holds: "pass" }), is: { kind: "merge" } },

  // Open review threads.
  { name: "threads a fix at this head was asked to answer keep waiting for that fix", b: { threads: { before: [], here: { ids: [4], ended: false } } }, f: facts({ threads: [thread(4)] }), is: wait("fix_working") },
  { name: "a thread an earlier fix answered is resolved", b: { threads: { before: [4], here: null } }, f: facts({ threads: [thread(4)] }), is: { kind: "resolve", threads: [4] } },
  { name: "only the resolvable threads are named", b: { threads: { before: [4, 5], here: null } }, f: facts({ threads: [thread(4), thread(5, false)] }), is: { kind: "resolve", threads: [4] } },
  { name: "a thread nobody can resolve is a person's", b: { threads: { before: [4], here: null } }, f: facts({ threads: [thread(4, false)] }), is: wait("threads_unresolvable") },
  { name: "a thread this repo's fixes don't cover is a person's", s: settings({ fix: ["conflicts", "ci"] }), f: facts({ threads: [thread(4)] }), is: wait("threads_uncovered") },
  { name: "a resolve asked 4 minutes ago is waited for", b: { threads: { before: [4], here: null }, asked: { resolve: 4 * MIN }, tries: { resolve: 1 } }, f: facts({ threads: [thread(4)] }), is: wait("resolving", 6 * MIN) },

  // Checks still running.
  { name: "checks running at a young head wait for the wedge window", b: { headAgeMs: 5 * MIN }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: [], running: true } }), is: wait("checks_running", 15 * MIN) },
  { name: "checks running past 20 minutes get their stuck jobs re-run", b: { headAgeMs: 25 * MIN }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: [], running: true } }), is: ask("unwedge") },
  { name: "checks that stay stuck are asked again only after the wedge window", b: { headAgeMs: 25 * MIN, asked: { unwedge: 5 * MIN }, tries: { unwedge: 1 } }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: [], running: true } }), is: wait("checks_running", 15 * MIN) },

  // A required check the head's workflow doesn't define (EXPECTED) is never wedged: bring the base in, never re-run.
  { name: "a required check the head's workflow does not produce asks for a branch update, never a re-run", b: { headAgeMs: 25 * MIN }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: ask("update") },
  { name: "a missing required check whose update did not land is a person's", b: { headAgeMs: 25 * MIN, asked: { update: 11 * MIN } }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: wait("required_missing") },
  { name: "a landed update that brought no new head still reaches the person hold", b: { headAgeMs: 25 * MIN, asked: { update: 11 * MIN }, landed: { update: true } }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: wait("required_missing") },
  { name: "EXPECTED beside a genuinely running check still waits for the wedge window", b: { headAgeMs: 5 * MIN }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: true } }), is: wait("checks_running", 15 * MIN) },
  { name: "an EXPECTED check on a young head waits for the wedge window before judging it absent", b: { headAgeMs: 5 * MIN }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: wait("checks_running", 15 * MIN) },
  { name: "an EXPECTED check beside a non-gating job still running inside the wedge window is not updated under", b: { headAgeMs: 15 * MIN }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: true } }), is: wait("checks_running", 5 * MIN) },
  { name: "a non-gating job still running past the wedge window is presumed stuck, and the base is brought in", b: { headAgeMs: 25 * MIN }, f: facts({ checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: true } }), is: ask("update") },
  { name: "a missing-check update asked at an earlier base is asked afresh when the base moves", b: { headAgeMs: 25 * MIN, asked: { update: 11 * MIN }, updateBase: "b1" }, f: facts({ baseSha: "b2", checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: ask("update") },
  { name: "a missing-check update asked at a base not yet recorded is asked afresh", b: { headAgeMs: 25 * MIN, asked: { update: 11 * MIN } }, f: facts({ baseSha: "b2", checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: ask("update") },
  { name: "a missing-check update at the current base stays the person's hold", b: { headAgeMs: 25 * MIN, asked: { update: 11 * MIN }, updateBase: "b2" }, f: facts({ baseSha: "b2", checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: wait("required_missing") },
  { name: "a fork's head missing a required check is a person's", b: { fork: true, landed: { fork_review: true }, headAgeMs: 25 * MIN }, f: facts({ fork: true, checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: wait("fork_behind") },
  { name: "a branch update GitHub refused at a head missing a required check is a person's", b: { refusedAsk: { update: "not allowed" }, updateBase: "b2", headAgeMs: 25 * MIN }, f: facts({ baseSha: "b2", checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: wait("update_refused") },
  { name: "a branch update GitHub refused at the old base is asked afresh once the base moves", b: { refusedAsk: { update: "not allowed" }, asked: { update: 11 * MIN }, updateBase: "b1", headAgeMs: 25 * MIN }, f: facts({ baseSha: "b2", checks: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false } }), is: ask("update") },

  // A review the branch rules need.
  { name: "tier `on` asks the App's approval", f: facts({ needsApproval: true, tier: "trivial" }), is: ask("approve") },
  { name: "tier `observe` leaves the approval to a person", f: facts({ needsApproval: true, tier: "standard" }), is: wait("approval") },
  { name: "tier `off` leaves the approval to a person", f: facts({ needsApproval: true, tier: "sensitive" }), is: wait("approval") },
  { name: "a repo code review doesn't watch has nothing to approve on", f: facts({ needsApproval: true, tier: null }), is: wait("approval") },
  { name: "the full preset turns the App's approval on for a sensitive PR", s: settings({ by_tier: PRESETS.full.by_tier }), f: facts({ needsApproval: true, tier: "sensitive" }), is: ask("approve") },
  { name: "the App's own approval on this head is not asked again", f: facts({ needsApproval: true, tier: "trivial", appApproved: true }), is: wait("approval") },
  { name: "a merge state GitHub has not worked out never posts the App's approval", f: facts({ needsApproval: true, tier: "trivial", appMayApprove: false }), is: wait("approval") },
  { name: "a fleet task's PR the App authored is a person's, with no approval call", f: facts({ needsApproval: true, tier: "trivial", task: "t1", authorBot: true }), is: wait("app_cannot_approve") },
  { name: "a PR the kernel published as the App is a person's too", f: facts({ needsApproval: true, tier: "trivial", published: true, authorBot: true }), is: wait("app_cannot_approve") },
  { name: "a task's PR the owner's token opened is the App's to approve", f: facts({ needsApproval: true, tier: "trivial", task: "t1" }), is: ask("approve") },
  { name: "a bot's PR with no task or publication is the App's to approve", f: facts({ needsApproval: true, tier: "trivial", authorBot: true }), is: ask("approve") },
  { name: "an App that can't approve here leaves it to a person, in the refusal's words", b: { refusedAsk: { approve: "no pull requests write" } }, f: facts({ needsApproval: true, tier: "trivial" }), is: wait("app_cannot_approve") },
  { name: "an approval asked 5 minutes ago is waited for", b: { asked: { approve: 5 * MIN }, tries: { approve: 1 } }, f: facts({ needsApproval: true, tier: "trivial" }), is: wait("approving", 5 * MIN) },
  { name: "an approval asked again waits twice as long each time, then is asked", b: { asked: { approve: 21 * MIN }, tries: { approve: 2 } }, f: facts({ needsApproval: true, tier: "trivial" }), is: ask("approve") },

  // The code host's verdict and the merge.
  { name: "a verdict that needs something done is a person's", f: notReady({ verdict: { do: "fail", why: "a skipped scan" } }), is: wait("verdict_fail") },
  { name: "a verdict that is only waiting waits for the host", f: notReady(), is: wait("verdict_wait") },
  { name: "work that arrives at a verdict hold's head is still fixed: a member's comment", f: notReady({ verdict: { do: "fail", why: "changes are requested" }, member_comments: 1 }), is: fix(["review"]) },
  { name: "work that arrives at a verdict hold's head is still fixed: a conflict", f: notReady({ verdict: { do: "fail", why: "changes are requested" }, dirty: true }), is: fix(["conflicts"]) },
  { name: "green checks GitHub has not yet called mergeable are read again", f: notReady({ settling: true }), is: ask("settle") },
  { name: "a settle read 30 seconds ago waits for the rest of its minute", b: { asked: { settle: 30_000 }, tries: { settle: 1 } }, f: notReady({ settling: true }), is: wait("settling", 30_000) },
  { name: "a settle read for the third time waits four minutes", b: { asked: { settle: MIN }, tries: { settle: 3 } }, f: notReady({ settling: true }), is: wait("settling", 3 * MIN) },
  { name: "settling is only read again where the merge is Ship's", s: settings({ unwatched: { merge: "off" }, by_tier: { ...PRESETS.cautious.by_tier, standard: { approve: "off", merge: "off" } } }), f: notReady({ settling: true }), is: wait("verdict_wait") },
  { name: "a tier whose merge is off leaves the merge to a person", s: settings({ by_tier: { ...PRESETS.cautious.by_tier, standard: { approve: "off", merge: "off" } } }), is: wait("merge_left") },
  { name: "a repo code review doesn't watch follows its unwatched rule", s: settings({ unwatched: { merge: "off" } }), f: facts({ tier: null }), is: wait("merge_left") },
  { name: "a ready PR merges", is: { kind: "merge" } },
  { name: "GitHub's refusal 30 seconds ago waits for the rest of the minute", b: { refused: { why: "stale", agoMs: 30_000 }, mergeAsks: 1 }, is: wait("merge_refused", 30_000) },
  { name: "a refusal after the third ask waits four minutes", b: { refused: { why: "stale", agoMs: MIN }, mergeAsks: 3 }, is: wait("merge_refused", 3 * MIN) },
  { name: "a refusal whose wait has passed is asked again", b: { refused: { why: "stale", agoMs: 2 * MIN }, mergeAsks: 1 }, is: { kind: "merge" } },
  { name: "a merge asked 5 minutes ago at this head is waited for", b: { mergeAsked: { head: "h1", agoMs: 5 * MIN }, mergeAsks: 1 }, is: wait("merging", 5 * MIN) },
  { name: "a merge asked 11 minutes ago at this head is asked again", b: { mergeAsked: { head: "h1", agoMs: 11 * MIN }, mergeAsks: 1 }, is: { kind: "merge" } },
  { name: "a merge asked at an earlier head says nothing of this one", b: { mergeAsked: { head: "h0", agoMs: MIN }, mergeAsks: 1 }, is: { kind: "merge" } },
];

test.each(ROWS)("round: $name", ({ s, b, f, paused, is }) => {
  expect(decide(s ?? settings(), book(b), f ?? facts(), paused ?? false)).toMatchObject(is);
});

test("a wait for a person with no row of its own bounds nothing: the same state answers the same, whatever the clock", () => {
  const a = decide(settings(), book({ headAgeMs: 1 }), facts({ needsApproval: true, tier: "sensitive" }), false);
  expect(a).toMatchObject({ kind: "wait", code: "approval" });
  expect(decide(settings(), book({ headAgeMs: 99 * MIN }), facts({ needsApproval: true, tier: "sensitive" }), false)).toEqual(a);
});

test("the doubling waits: a re-asked write starts at ten minutes and stops at two hours, a merge refusal starts at one minute and stops at an hour", () => {
  expect([0, 1, 2, 3, 4, 5, 6, 7].map(backoff)).toEqual([10, 10, 20, 40, 80, 120, 120, 120].map((m) => m * MIN));
  expect([0, 1, 2, 3, 4, 7, 8, 20].map(refusedWait)).toEqual([1, 1, 2, 4, 8, 60, 60, 60].map((m) => m * MIN));
});

test("conventionalTitle keeps a title the check takes and makes one it rejects", () => {
  expect(conventionalTitle("feat(api): add export")).toBeUndefined();
  expect(conventionalTitle("fix!: drop it")).toBeUndefined();
  expect(conventionalTitle("Add export")).toBe("chore: Add export");
  expect(conventionalTitle("Fix: crash on start")).toBe("fix: crash on start");
  expect(conventionalTitle("feat add export")).toBe("feat: add export");
  expect(conventionalTitle("   ")).toBeUndefined();
});

test("the status line says only what a person needs: holds and the pause, once per state, in fixed words", () => {
  expect(statusLine({ kind: "wait", code: "stopped", why: "x" })).toContain("Ship is paused on this pull request");
  expect(statusLine({ kind: "wait", code: "fork_fix", why: "needs a fix" })).toBe("Ship stopped working on this pull request: needs a fix. A new commit or a new hand-off (the `ship` label or `/ship`) resumes it.");
  expect(statusLine({ kind: "wait", code: "capped", why: "the round cap is reached" })).toContain("A person lifts it");
  expect(statusLine({ kind: "wait", code: "intent_unverified", why: "the merge could not be verified" })).toBe("Ship stopped working on this pull request: the merge could not be verified. A person checks the merge, or a new hand-off (the `ship` label or `/ship`) resumes it.");
  expect(statusLine({ kind: "wait", code: "approval", why: "x" })).toBeUndefined();
  expect(statusLine({ kind: "wait", code: "fix_working", why: "x" })).toBeUndefined();
  expect(statusLine({ kind: "fix", fixes: ["ci"], retry: 0 })).toBeUndefined();
  expect(statusLine({ kind: "merge" })).toContain("Ship asked to merge");
  expect(statusLine({ kind: "reapprove" })).toContain("fresh review");
});

// The repo's effective settings, and what a change loosens (the owner's to approve, never an agent's).
const FLEET: string[] = [];
type SettingsRow = { name: string; raw: unknown; repo: string; fleet: string[]; is: object | null };
const SETTINGS_ROWS: SettingsRow[] = [
  { name: "no entry and outside the fleet is not Ship's", raw: {}, repo: "acme/api", fleet: FLEET, is: null },
  { name: "a fleet pattern makes a repo Ship's with no entry", raw: {}, repo: "acme/api", fleet: ["acme/*"], is: { enabled: true } },
  { name: "the fleet pattern matches whatever the case", raw: {}, repo: "Acme/API", fleet: ["acme/api"], is: { enabled: true } },
  { name: "an entry's own preset starts from that preset", raw: { defaults: "cautious", repos: { "acme/api": "full" } }, repo: "acme/api", fleet: FLEET, is: { protected: [], caps: { wakes_per_head: null, ci_rounds: null, rounds: null } } },
  { name: "an entry that names no preset inherits the defaults' own fields", raw: { defaults: { rebase: "behind" }, repos: { "acme/api": { quiet_pr_days: 7 } } }, repo: "acme/api", fleet: FLEET, is: { rebase: "behind", quiet_pr_days: 7 } },
  { name: "a repo's merge-only tier override keeps the defaults' approve for that tier", raw: { defaults: { by_tier: { trivial: { approve: "off" } } }, repos: { "acme/api": { by_tier: { trivial: { merge: "ready" } } } } }, repo: "acme/api", fleet: FLEET, is: { by_tier: { trivial: { approve: "off", merge: "ready" } } } },
  { name: "one tier's merge off changes that tier alone", raw: { repos: { "acme/api": { by_tier: { sensitive: { merge: "off" } } } } }, repo: "acme/api", fleet: FLEET, is: { by_tier: { skip: { merge: "ready" }, sensitive: { merge: "off" } }, unwatched: { merge: "ready" } } },
  { name: "retired cap keys are read away", raw: { repos: { "acme/api": { caps: { wakes_per_head: 2, usd: 5, same_check_heads: 2 }, actions: [{ on: "merged" }] } } }, repo: "acme/api", fleet: FLEET, is: { caps: { wakes_per_head: 2, ci_rounds: 3, rounds: 30 } } },
];
test.each(SETTINGS_ROWS)("settings: $name", ({ raw, repo, fleet, is }) => {
  const got = effective(raw, repo, fleet);
  if (is === null) expect(got).toBeNull();
  else expect(got).toMatchObject(is);
});

test.each([
  { name: "the full preset loosens a cautious repo", before: { repos: { "acme/api": "cautious" } }, after: { repos: { "acme/api": "full" } }, is: ["acme/api.by_tier.standard.approve", "acme/api.by_tier.sensitive.approve", "acme/api.caps.wakes_per_head", "acme/api.caps.ci_rounds", "acme/api.caps.rounds", "acme/api.protected"] },
  { name: "turning on handoff for everyone loosens", before: { repos: { "acme/api": "cautious" } }, after: { repos: { "acme/api": { handoff: "all" } } }, is: ["acme/api.handoff"] },
  { name: "tightening a cap loosens nothing", before: { repos: { "acme/api": "cautious" } }, after: { repos: { "acme/api": { caps: { rounds: 5 } } } }, is: [] },
  { name: "raising a cap loosens", before: { repos: { "acme/api": "cautious" } }, after: { repos: { "acme/api": { caps: { rounds: 50 } } } }, is: ["acme/api.caps.rounds"] },
  { name: "removing a cap loosens", before: { repos: { "acme/api": "cautious" } }, after: { repos: { "acme/api": { caps: { rounds: null } } } }, is: ["acme/api.caps.rounds"] },
  { name: "turning dependabot on is the owner's", before: { repos: { "acme/api": "cautious" } }, after: { repos: { "acme/api": { dependabot: "failing" } } }, is: ["acme/api.dependabot"] },
  { name: "closing quiet PRs is the owner's, a longer wait is not", before: { repos: { "acme/api": { quiet_pr_days: 7 } } }, after: { repos: { "acme/api": { quiet_pr_days: 14 } } }, is: [] },
  { name: "a shorter quiet wait is the owner's", before: { repos: { "acme/api": { quiet_pr_days: 7 } } }, after: { repos: { "acme/api": { quiet_pr_days: 3 } } }, is: ["acme/api.quiet_pr_days"] },
  { name: "ignoring an author is the owner's", before: { repos: { "acme/api": "cautious" } }, after: { repos: { "acme/api": { ignore_authors: ["bob"] } } }, is: ["acme/api.ignore_authors"] },
  { name: "adding a fix kind loosens, dropping one does not", before: { repos: { "acme/api": { fix: ["ci"] } } }, after: { repos: { "acme/api": { fix: ["ci", "review"] } } }, is: ["acme/api.fix"] },
  { name: "dropping a fix kind loosens nothing", before: { repos: { "acme/api": "cautious" } }, after: { repos: { "acme/api": { fix: ["ci"] } } }, is: [] },
  { name: "a repo added to Ship is the owner's", before: {}, after: { repos: { "acme/new": "cautious" } }, is: ["acme/new.enabled"] },
  { name: "a merge turned on for a tier loosens", before: { repos: { "acme/api": { by_tier: { sensitive: { merge: "off" } } } } }, after: { repos: { "acme/api": "cautious" } }, is: ["acme/api.by_tier.sensitive.merge"] },
])("settings loosen: $name", ({ before, after, is }) => {
  expect(loosens(before, after, FLEET).sort()).toEqual([...is].sort());
});
