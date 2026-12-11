import { expect, test } from "bun:test";
import { checksOf, decide, MergeState, type Decision, type Path, type Review } from "../src/merge-rule.ts";
import { mergeState } from "./merge-state.ts";

// The merge rule, judged from GitHub's view of a PR at the head the caller bound: one row per situation, each the rule's own answer.
// (The tool around it, binding a merge to its head and proving a lost answer, is codehost.test.ts's.)
const HEAD = "a".repeat(40);
const PASS: Review = { verdict: "pass" };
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
  { name: "no checks yet waits", state: asked({ checks: [] }), is: { do: "wait" }, why: "no checks on its head yet" },
  { name: "code review's open findings wait", state: asked({}), review: { verdict: "wait", reasons: ["2 open findings"] }, is: { do: "wait" }, why: "code review: 2 open findings" },
  { name: "no code review asked: a green head waits on its verdict, never on a check", state: asked({}), review: "unchecked", is: { do: "wait" }, why: "code review's verdict was not asked" },
  { name: "a stop label the caller names holds", state: asked({ labels: ["halt"] }), stop: "halt", is: { do: "wait" }, why: "it carries the `halt` label" },
  { name: "without the argument that label is just a label", state: asked({ labels: ["halt"] }), is: { do: "merge" } },
  { name: "the default hold label holds besides the caller's", state: asked({ labels: ["ship:stop"] }), stop: "halt", is: { do: "wait" }, why: "`ship:stop`" },
  // A cancelled check of a superseded run is no verdict; a name whose only run was cancelled is red.
  {
    name: "a superseded run's cancelled aggregate and a skip over an older cancel don't hold a green head",
    state: asked({
      checks: [
        { name: "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'", conclusion: "CANCELLED" },
        { name: "nightly-alert", conclusion: "CANCELLED" },
        { name: "nightly-alert", conclusion: "SKIPPED" },
        { name: "ci-required", conclusion: "SUCCESS" },
      ],
    }),
    is: { do: "merge" },
  },
  { name: "a required name whose only run was cancelled is red, not a wait", state: asked({ checks: [{ name: "build", conclusion: "CANCELLED" }, { name: "ci-required", conclusion: "SUCCESS" }] }), is: { do: "fail" }, why: "1 check(s) failed" },
  {
    name: "an aggregate whose only run was cancelled is unsettled: a wait",
    state: asked({ checks: [{ name: "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'", conclusion: "CANCELLED" }, { name: "build", conclusion: "SUCCESS" }] }),
    is: { do: "wait" },
    why: "superseded",
  },
  // Only the checks the base branch requires gate; a branch that requires none gates on all.
  { name: "a red non-required check is informational", state: asked({ checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }, { name: "legacy-tree", conclusion: "FAILURE", required: false }] }), is: { do: "merge" } },
  { name: "a required check red holds", state: asked({ checks: [{ name: "ci-required", conclusion: "FAILURE", required: true }, { name: "legacy-tree", conclusion: "SUCCESS", required: false }] }), is: { do: "fail" } },
  { name: "a non-required check still running holds nothing", state: asked({ checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }, { name: "docs", conclusion: null, required: false }] }), is: { do: "merge" } },
  { name: "a required check still running waits", state: asked({ checks: [{ name: "ci-required", conclusion: null, required: true }] }), is: { do: "wait" }, why: "still running" },
  { name: "with no check required every one gates", state: asked({ checks: [{ name: "ci", conclusion: "SUCCESS", required: false }, { name: "lint", conclusion: "FAILURE", required: false }] }), is: { do: "fail" } },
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
  { name: "a code-owner request on a state GitHub has not worked out waits for a person and never authorizes the App's approval", state: asked({ merge: "UNKNOWN" }, codeOwner), is: { do: "wait", approval: true, appApprove: false }, why: "code owner's approving review", not: ["settling"] },
  { name: "a merge-queue branch with a code-owner request still enters the queue, since its BLOCKED is the queue's", state: asked({ merge: "BLOCKED", queue: true }, codeOwner), path: { queue: true }, is: { do: "merge", via: "queue" } },
];

test.each(ROWS)("the merge rule: $name", ({ state, review, path, stop, is, why, not }) => {
  const d = decide(state, HEAD, review ?? PASS, path, stop);
  expect(d).toMatchObject(is);
  if (why) expect((d as { why: string }).why).toContain(why);
  for (const k of not ?? []) expect(d).not.toHaveProperty(k);
});

test("the checks a PR shows are each name's judged run; an informational one is marked, an unsettled aggregate is pending", () => {
  const shown = (o: Opts) => checksOf(MergeState.parse(mergeState(o).data).repository?.pullRequest as never).map(({ name, status, required }) => ({ name, status, ...(required === false ? { required } : {}) }));
  expect(shown({ checks: [{ name: "ci-required", conclusion: "SUCCESS", required: true }, { name: "legacy-tree", conclusion: "FAILURE", required: false }] })).toEqual([{ name: "ci-required", status: "SUCCESS" }, { name: "legacy-tree", status: "FAILURE", required: false }]);
  const cancelled = shown({ checks: [{ name: "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'", conclusion: "CANCELLED" }, { name: "build", conclusion: "SUCCESS" }] });
  expect(cancelled).toContainEqual({ name: "ci-required", status: "PENDING" });
  expect(cancelled.some((c) => c.name === "ci-required" && c.status === "CANCELLED")).toBe(false);
});
