import { expect, test } from "bun:test";
import { checkSummary, checksOf, decide, MergeState, type Decision, type Path, type Review } from "../src/merge-rule.ts";
import { mergeState } from "./merge-state.ts";

// The merge rule, judged from GitHub's view of a PR at the head the caller bound: one row per situation, each the rule's own answer.
// (The tool around it, binding a merge to its head and proving a lost answer, is codehost.test.ts's.)
const HEAD = "a".repeat(40);
const SOURCE = ".github/supply-chain-source-exceptions.yaml";
const EXCEPTIONS = ".github/supply-chain-exceptions.yaml";
const PASS: Review = { verdict: "pass", reviewedHead: HEAD };
const UNREVIEWED: Review = { verdict: "pass" };
// The gate passes a head on the review of an older one (push reviews used up, a tier reviewed only on opening).
const EARLIER: Review = { verdict: "pass", reviewedHead: "c".repeat(40) };
const OLD = `  - { ecosystem: npm, package: old, version: 1.0.0, owner: approved, expires: 2026-01-01, reason: "r" }`;
const FIX = `  - { ecosystem: apt, package: libc6, version: 2.41-12+deb13u6, advisory: CVE-2026-84243, reason: "DSA-6693-1 (2026-12-08), under 7 days old" }`;
/** A change to the exceptions file: what its `exceptions:` list holds on the base and at the head. */
const excepts = (head: string[], base: string[] = [OLD], o: Opts = {}, reviewed?: string[]) => asked({ files: [EXCEPTIONS, "core/Dockerfile"], ...o }, { files: { pageInfo: { hasNextPage: false }, nodes: [{ path: EXCEPTIONS }, { path: "core/Dockerfile" }], exceptions: { base: ["exceptions:", ...base].join("\n"), head: ["# header", "exceptions:", ...head].join("\n"), ...(reviewed ? { reviewed: ["exceptions:", ...reviewed].join("\n") } : {}) } } });
const HELD = { do: "wait", approval: true, appApprove: false } as const;
type Check = { name: string; conclusion: string | null; required?: boolean };
type Opts = Parameters<typeof mergeState>[0];

const ci = (conclusion: string | null): Check[] => [{ name: "ci", conclusion }];
const codeOwner = { reviewRequests: { totalCount: 1, nodes: [{ asCodeOwner: true }] } };
const asked = (o: Opts, patch: Record<string, unknown> = {}) => {
  const state = mergeState(o);
  Object.assign(state.data.repository.pullRequest, patch);
  return MergeState.parse(state.data);
};

type Row = { name: string; state: ReturnType<typeof asked>; review?: Review; path?: Path; stop?: string; is: Partial<Decision> & Record<string, unknown>; why?: string; not?: string[] };
const ROWS: Row[] = [
  { name: "every check green and code review passing merges, squashed, direct", state: asked({}), is: { do: "merge", method: "squash", via: "direct" } },
  { name: "a check still running waits", state: asked({ checks: ci(null) }), is: { do: "wait" }, why: "checks are still running" },
  { name: "a failed check fails", state: asked({ checks: ci("FAILURE") }), is: { do: "fail" }, why: "1 check(s) failed" },
  { name: "a head that moved fails", state: asked({ head: "b".repeat(40) }), is: { do: "fail" }, why: "its head moved" },
  { name: "code review's open findings wait", state: asked({}), review: { verdict: "wait", reasons: ["2 open findings"] }, is: { do: "wait" }, why: "code review: 2 open findings" },
  { name: "no code review asked: a green head waits on its verdict, never on a check", state: asked({}), review: "unchecked", is: { do: "wait" }, why: "code review's verdict was not asked" },
  { name: "a stop label the caller names holds", state: asked({ labels: ["halt"] }), stop: "halt", is: { do: "wait" }, why: "it carries the `halt` label" },
  { name: "without the argument that label is just a label", state: asked({ labels: ["halt"] }), is: { do: "merge" } },
  { name: "the default hold label holds besides the caller's", state: asked({ labels: ["ship:stop"] }), stop: "halt", is: { do: "wait" }, why: "`ship:stop`" },
  // A cancellation is no verdict once a later run judged the name; a name whose only run was cancelled is red. GitHub counts a skip as a pass.
  { name: "a cancelled run under a later green one of its name doesn't hold the head", state: asked({ checks: [{ name: "build", conclusion: "CANCELLED" }, { name: "build", conclusion: "SUCCESS" }] }), is: { do: "merge" } },
  { name: "a skip over an older cancellation stands, and a skip passes", state: asked({ checks: [{ name: "lint", conclusion: "CANCELLED" }, { name: "lint", conclusion: "SKIPPED" }, ...ci("SUCCESS")] }), is: { do: "merge" } },
  { name: "a skip never replaces a real red result of its name", state: asked({ checks: [{ name: "lint", conclusion: "FAILURE" }, { name: "lint", conclusion: "SKIPPED" }] }), is: { do: "fail" }, why: "1 check(s) failed" },
  { name: "a name whose only run was cancelled is red, not a wait", state: asked({ checks: [{ name: "build", conclusion: "CANCELLED" }, ...ci("SUCCESS")] }), is: { do: "fail" }, why: "1 check(s) failed" },
  { name: "a conclusion the rule doesn't know is red, never a pass", state: asked({ checks: [{ name: "build", conclusion: "STALE" }] }), is: { do: "fail" } },
  // Only the checks the base branch requires gate; a branch that requires none, or whose rules can't be read, gates on every one that reported.
  { name: "a red non-required check is informational", state: asked({ checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }, { name: "legacy-tree", conclusion: "FAILURE", required: false }] }), path: { queue: false, required: ["ci-required"] }, is: { do: "merge" } },
  { name: "a required check red holds", state: asked({ checks: [{ name: "ci-required", conclusion: "FAILURE", required: true }, { name: "legacy-tree", conclusion: "SUCCESS", required: false }] }), path: { queue: false, required: ["ci-required"] }, is: { do: "fail" } },
  { name: "a non-required check still running holds nothing", state: asked({ checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }, { name: "docs", conclusion: null, required: false }] }), path: { queue: false, required: ["ci-required"] }, is: { do: "merge" } },
  { name: "a required check still running waits", state: asked({ checks: [{ name: "ci-required", conclusion: null, required: true }] }), path: { queue: false, required: ["ci-required"] }, is: { do: "wait" }, why: "still running" },
  { name: "a required check that never reported is still to come: a wait, never a pass", state: asked({ checks: [{ name: "build", conclusion: "SUCCESS", required: false }] }), path: { queue: false, required: ["ci-required"] }, is: { do: "wait" }, why: "1 required check(s) have not reported" },
  { name: "a required check with no check on the head at all waits", state: asked({ checks: [] }), path: { queue: false, required: ["ci-required"] }, is: { do: "wait" }, why: "have not reported" },
  {
    name: "the raw name a cancelled run leaves is not the required check: it stays to come",
    state: asked({ checks: [{ name: "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'", conclusion: "CANCELLED", required: false }, { name: "build", conclusion: "SUCCESS", required: false }] }),
    path: { queue: false, required: ["ci-required"] },
    is: { do: "wait" },
    why: "have not reported",
  },
  { name: "a run of a required name GitHub says is not the required one (another App's) reports nothing", state: asked({ checks: [{ name: "ci-required", conclusion: "SUCCESS", required: false }] }), path: { queue: false, required: ["ci-required"] }, is: { do: "wait" }, why: "have not reported" },
  { name: "a required code review mirror that reported is not missing: the kernel's verdict decides", state: asked({ checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }], statuses: [{ context: "aidenhq/review", state: "SUCCESS", required: true }] }), path: { queue: false, required: ["ci-required", "aidenhq/review"] }, is: { do: "merge" } },
  { name: "a required check that was skipped passes, as GitHub counts it", state: asked({ checks: [{ name: "ci-required", conclusion: "SKIPPED", required: true }] }), path: { queue: false, required: ["ci-required"] }, is: { do: "merge" } },
  { name: "a required check whose only run was cancelled is red", state: asked({ checks: [{ name: "ci-required", conclusion: "CANCELLED", required: true }] }), path: { queue: false, required: ["ci-required"] }, is: { do: "fail" } },
  { name: "with no check required every one gates", state: asked({ checks: [{ name: "ci", conclusion: "SUCCESS", required: false }, { name: "lint", conclusion: "FAILURE", required: false }] }), path: { queue: false, required: [] }, is: { do: "fail" } },
  { name: "no required checks: one green and one still running waits", state: asked({ checks: [...ci("SUCCESS"), { name: "lint", conclusion: null }] }), path: { queue: false, required: [] }, is: { do: "wait" }, why: "still running" },
  { name: "no required checks: every reported check green and code review passing merges", state: asked({ checks: [...ci("SUCCESS"), { name: "lint", conclusion: "SUCCESS" }] }), path: { queue: false, required: [] }, is: { do: "merge" } },
  { name: "no required checks: every reported check green waits on code review's verdict, never merges unchecked", state: asked({}), path: { queue: false, required: [] }, review: "unchecked", is: { do: "wait" }, why: "code review's verdict was not asked" },
  { name: "no required checks and none reported (a repo with no CI): code review's verdict alone gates", state: asked({ checks: [] }), path: { queue: false, required: [] }, is: { do: "merge" } },
  { name: "no required checks and none reported: without code review's verdict it waits", state: asked({ checks: [] }), path: { queue: false, required: [] }, review: { verdict: "wait", reasons: [] }, is: { do: "wait" }, why: "code review" },
  { name: "rules that could not be read gate like none: a red reported check fails", state: asked({ checks: [...ci("SUCCESS"), { name: "lint", conclusion: "FAILURE" }] }), is: { do: "fail" } },
  { name: "rules that could not be read gate like none: GitHub's own BLOCKED still never merges", state: asked({ merge: "BLOCKED" }), is: { do: "wait", settling: true } },
  // The approval check approval-carry posts: failed it is red; still judged, or its observe twin, it holds nothing.
  { name: "a failed approval check holds like any red check", state: asked({ checks: [...ci("SUCCESS"), { name: "aidenhq/approval-holds", conclusion: "FAILURE" }] }), is: { do: "fail" } },
  { name: "an approval check still being judged holds nothing", state: asked({ checks: [...ci("SUCCESS"), { name: "aidenhq/approval-holds", conclusion: null }] }), is: { do: "merge" } },
  { name: "the observe twin still being judged holds nothing", state: asked({ checks: [...ci("SUCCESS"), { name: "aidenhq/approval-holds (observe)", conclusion: null }] }), is: { do: "merge" } },
  // What GitHub's merge state says beyond the checks.
  { name: "a conflict GitHub reports is the repair's, never a merge ask", state: asked({ merge: "DIRTY" }), is: { do: "fail" }, why: "conflicts" },
  { name: "BLOCKED on a head every gate passes is a wait that clears by itself", state: asked({ merge: "BLOCKED" }), is: { do: "wait", settling: true }, why: "BLOCKED" },
  { name: "UNKNOWN on a head every gate passes is a wait that clears by itself", state: asked({ merge: "UNKNOWN" }), is: { do: "wait", settling: true }, why: "UNKNOWN" },
  { name: "a branch rule that needs a review says it needs an approval", state: asked({ merge: "BLOCKED" }, { reviewDecision: "REVIEW_REQUIRED" }), is: { do: "wait", approval: true }, why: "approving review", not: ["settling"] },
  { name: "a review rule is never guessed past while GitHub has not worked its state out", state: asked({ merge: "UNKNOWN" }, { reviewDecision: "REVIEW_REQUIRED" }), is: { do: "wait", approval: true } },
  { name: "a code-owner request with no review count says it needs an approval, never that GitHub is settling", state: asked({ merge: "BLOCKED" }, codeOwner), is: { do: "wait", approval: true }, why: "code owner's approving review", not: ["settling"] },
  { name: "a code-owner request on a state GitHub has not worked out waits for a person and never authorizes the App's approval", state: asked({ merge: "UNKNOWN" }, codeOwner), is: { do: "wait", approval: true, appApprove: false, settling: true }, why: "code owner's approving review" },
  { name: "a merge-queue branch with a code-owner request still enters the queue, since its BLOCKED is the queue's", state: asked({ merge: "BLOCKED", queue: true }, codeOwner), path: { queue: true }, is: { do: "merge", via: "queue" } },
  { name: "BLOCKED with every required check green and a review missing is a review hold, not a missing check", state: asked({ merge: "BLOCKED", checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }] }, { reviewDecision: "REVIEW_REQUIRED" }), path: { queue: false, required: ["ci-required"] }, is: { do: "wait", approval: true }, why: "approving review", not: ["settling"] },
  { name: "BLOCKED on a merge-queue branch with every required check green is the queue's hold: it enters the queue", state: asked({ merge: "BLOCKED", queue: true, checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }] }), path: { queue: true, required: ["ci-required"] }, is: { do: "merge", via: "queue" } },
  // A supply-chain exception file is approved by a person's review on its head, and the source file alone so no change records its own approval.
  { name: "a source-exceptions change with no head approval waits for a person, never the App's approval", state: asked({ files: [SOURCE] }), is: { do: "wait", approval: true, appApprove: false }, why: "needs a person's approving review on its head", not: ["settling"] },
  { name: "a writer's approval on the source change's head merges", state: asked({ files: [SOURCE], reviews: [{ state: "APPROVED", login: "maya" }] }), is: { do: "merge" } },
  { name: "an approval on an earlier head does not count", state: asked({ files: [SOURCE], reviews: [{ state: "APPROVED", login: "maya", oid: "b".repeat(40) }] }), is: { do: "wait", approval: true, appApprove: false }, why: "approving review on its head" },
  { name: "a Bot's approval does not count", state: asked({ files: [SOURCE], reviews: [{ state: "APPROVED", login: "aidenhq-alpha", bot: true }] }), is: { do: "wait", approval: true, appApprove: false } },
  { name: "a [bot] login's approval does not count", state: asked({ files: [SOURCE], reviews: [{ state: "APPROVED", login: "aidenhq-alpha[bot]" }] }), is: { do: "wait", approval: true, appApprove: false } },
  { name: "a source-exceptions change bundled with another path fails and names it", state: asked({ files: [SOURCE, "core/Dockerfile"] }), is: { do: "fail" }, why: "must go alone, and this also changes core/Dockerfile" },
  { name: "an added entry naming an advisory merges on green checks and code review", state: excepts([OLD, FIX]), is: { do: "merge" } },
  { name: "removing entries needs no one, reviewed or not", state: excepts([]), review: UNREVIEWED, is: { do: "merge" } },
  { name: "an advisory entry code review never covered waits for a person", state: excepts([OLD, FIX]), review: UNREVIEWED, is: HELD, why: "code review did not review" },
  { name: "an advisory entry added after the last review waits for a person", state: excepts([OLD, FIX], [OLD], {}, [OLD]), review: EARLIER, is: HELD, why: "code review did not review" },
  { name: "a push after the last review that leaves its reviewed entry alone merges", state: excepts([OLD, FIX], [OLD], {}, [OLD, FIX]), review: EARLIER, is: { do: "merge" } },
  { name: "an advisory entry waits for a person when the reviewed head's file was not read", state: excepts([OLD, FIX]), review: EARLIER, is: HELD, why: "code review did not review" },
  { name: "an advisory entry still waits on code review's verdict", state: excepts([OLD, FIX]), review: { verdict: "wait", reasons: ["2 open findings"] }, is: { do: "wait" }, why: "code review: 2 open findings", not: ["approval"] },
  { name: "an added owner-approved entry waits for a person, never the App's approval", state: excepts([OLD], []), is: HELD, why: "without a security advisory" },
  { name: "a changed owner-approved entry waits for a person", state: excepts([OLD.replace("2026-01-01", "2027-01-01")]), is: HELD, why: "without a security advisory", not: ["settling"] },
  ...[
    ["an advisory that is no id", FIX.replace("CVE-2026-84243", "pending")],
    ["an owner key beside an advisory", FIX.replace("reason:", "owner: approved, reason:")],
    ["an advisory hidden in the reason", OLD.replace('owner: approved, expires: 2026-01-01, reason: "r"', 'reason: "r, advisory: CVE-2026-84243"')],
    ["a new source", FIX.replace("reason:", "source: https://x.example/a.tgz, reason:")],
    ["a shape CI does not read", "  - ecosystem: npm"],
  ].map(([what, line]) => ({ name: `an entry with ${what} waits for a person`, state: excepts([OLD, line ?? ""]), is: HELD })),
  { name: "a person's approval on the head merges any entry", state: excepts(["  - nonsense"], [], { reviews: [{ state: "APPROVED", login: "maya" }] }), is: { do: "merge" } },
  { name: "an exceptions file that could not be read waits for a person", state: asked({ files: [EXCEPTIONS] }), is: HELD, why: "could not be read" },
  { name: "a cut file list fails closed", state: asked({ filesCut: true }), is: { do: "fail" }, why: "more than 100 files" },
  { name: "a cut review list fails closed", state: asked({ files: [SOURCE] }, { latestOpinionatedReviews: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } }), is: { do: "fail" }, why: "more than 100 reviews" },
  // A rename's destination is its `path`, so the source path comes from the REST read and is still a change to the protected file.
  { name: "a source-exceptions file renamed away and bundled with another path fails", state: asked({}, { files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "docs/old.yaml", changeType: "RENAMED" }, { path: "core/Dockerfile", changeType: "MODIFIED" }], previousPaths: [SOURCE] } }), is: { do: "fail" }, why: "must go alone" },
  { name: "a rename whose source could not be read fails closed", state: asked({}, { files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "docs/old.yaml", changeType: "RENAMED" }] } }), is: { do: "fail" }, why: "renamed files could not be read" },
];

test.each(ROWS)("the merge rule: $name", ({ state, review, path, stop, is, why, not }) => {
  const d = decide(state, HEAD, review ?? PASS, path, stop);
  expect(d).toMatchObject(is);
  if (why) expect((d as { why: string }).why).toContain(why);
  for (const k of not ?? []) expect(d).not.toHaveProperty(k);
});

test("the checks a PR shows are each name's judged run; an informational one is marked, a required one not yet reported is expected", () => {
  const shown = (o: Opts, required?: string[]) => checksOf(MergeState.parse(mergeState(o).data).repository?.pullRequest as never, required).map(({ name, status, required }) => ({ name, status, ...(required === false ? { required } : {}) }));
  expect(shown({ checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }, { name: "legacy-tree", conclusion: "FAILURE", required: false }] }, ["ci-required"])).toEqual([{ name: "ci-required", status: "SUCCESS" }, { name: "legacy-tree", status: "FAILURE", required: false }]);
  const cancelled = shown({ checks: [{ name: "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'", conclusion: "CANCELLED", required: false }, { name: "build", conclusion: "SUCCESS", required: false }] }, ["ci-required"]);
  expect(cancelled).toContainEqual({ name: "ci-required", status: "EXPECTED" });
  expect(shown({ checks: [] })).toEqual([]);
});

// What a reader that acts on CI (Ship) gets of the whole list: the checks that gate judged once, the approval check apart.
const SUMMARY: { name: string; o: Opts; required?: string[]; cut?: boolean; is: ReturnType<typeof checkSummary> }[] = [
  { name: "every check green", o: {}, is: { check_summary: { state: "green", failing: [], complete: true, missing: [], running: false }, approval_check: "absent" } },
  { name: "a failed check is red, by name", o: { checks: [...ci("SUCCESS"), { name: "lint", conclusion: "FAILURE" }] }, is: { check_summary: { state: "red", failing: ["lint"], complete: true, missing: [], running: false }, approval_check: "absent" } },
  { name: "a check still running is pending", o: { checks: ci(null) }, is: { check_summary: { state: "pending", failing: [], complete: true, missing: [], running: true }, approval_check: "absent" } },
  { name: "red outranks pending", o: { checks: [{ name: "lint", conclusion: "FAILURE" }, { name: "test", conclusion: null }] }, is: { check_summary: { state: "red", failing: ["lint"], complete: true, missing: [], running: true }, approval_check: "absent" } },
  { name: "an informational red check is no CI failure", o: { checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }, { name: "legacy-tree", conclusion: "FAILURE", required: false }] }, required: ["ci-required"], is: { check_summary: { state: "green", failing: [], complete: true, missing: [], running: false }, approval_check: "absent" } },
  { name: "a required check not yet reported is pending", o: { checks: [{ name: "build", conclusion: "SUCCESS", required: false }] }, required: ["ci-required"], is: { check_summary: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: false }, approval_check: "absent" } },
  { name: "a cancelled run under a later green one is green; a name only cancelled is red", o: { checks: [{ name: "build", conclusion: "CANCELLED" }, { name: "build", conclusion: "SUCCESS" }, { name: "e2e", conclusion: "CANCELLED" }] }, is: { check_summary: { state: "red", failing: ["e2e"], complete: true, missing: [], running: false }, approval_check: "absent" } },
  { name: "a failed approval check is no CI failure: it is judged apart", o: { checks: [...ci("SUCCESS"), { name: "aidenhq/approval-holds", conclusion: "FAILURE" }] }, is: { check_summary: { state: "green", failing: [], complete: true, missing: [], running: false }, approval_check: "fail" } },
  { name: "an approval check still judging is pending apart from CI", o: { checks: [...ci("SUCCESS"), { name: "aidenhq/approval-holds", conclusion: null }] }, is: { check_summary: { state: "green", failing: [], complete: true, missing: [], running: false }, approval_check: "pending" } },
  { name: "a passing approval check passes", o: { checks: [...ci("SUCCESS"), { name: "aidenhq/approval-holds", conclusion: "SUCCESS" }] }, is: { check_summary: { state: "green", failing: [], complete: true, missing: [], running: false }, approval_check: "pass" } },
  { name: "the observe twin is never a result, nor CI work", o: { checks: [...ci("SUCCESS"), { name: "aidenhq/approval-holds (observe)", conclusion: null }] }, is: { check_summary: { state: "green", failing: [], complete: true, missing: [], running: false }, approval_check: "absent" } },
  { name: "a required approval check not posted yet is approval's to judge, never CI's", o: {}, required: ["ci", "aidenhq/approval-holds"], is: { check_summary: { state: "green", failing: [], complete: true, missing: [], running: false }, approval_check: "pending" } },
  { name: "a required approval check only another App posted is still to come", o: { checks: [...ci("SUCCESS"), { name: "aidenhq/approval-holds", conclusion: "SUCCESS", required: false }] }, required: ["aidenhq/approval-holds"], is: { check_summary: { state: "green", failing: [], complete: true, missing: [], running: false }, approval_check: "pending" } },
  { name: "a non-gating job still going beside a required name not yet reported: both are told, so a required aggregate may still come", o: { checks: [{ name: "lint", conclusion: null, required: false }] }, required: ["ci-required"], is: { check_summary: { state: "pending", failing: [], complete: true, missing: ["ci-required"], running: true }, approval_check: "absent" } },
  { name: "a rollup cut short is incomplete", o: { checks: ci("FAILURE") }, cut: true, is: { check_summary: { state: "red", failing: ["ci"], complete: false, missing: [], running: false }, approval_check: "absent" } },
];
test.each(SUMMARY)("the check summary: $name", ({ o, required, cut, is }) => {
  const data = mergeState(o).data;
  if (cut) data.repository.pullRequest.commits.nodes[0]!.commit.statusCheckRollup.contexts.pageInfo.hasNextPage = true;
  expect(checkSummary(MergeState.parse(data).repository?.pullRequest as never, required)).toEqual(is);
});
