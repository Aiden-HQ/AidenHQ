import { z } from "@aidenhq/core-sdk";

// The merge rule, ported from legacy merge-gate.ts `decide` (the merge queue's path) and aidenhq-sdk/checks.ts: whether a
// PR merges now, from GitHub's view of it (graphql/merge_state.graphql). Pure: no I/O. A PR merges only when it is open on
// the default branch, at the head the caller bound, every named check is green on that head (each name by its newest run,
// as branch protection judges it), code review's verdict passes that head (its `review:gate`, through the kernel), and
// GitHub can merge it.
// Anything else waits or fails with the reason; nothing here updates, rebases or re-runs. Missing evidence (no checks, a
// truncated page of checks, the aggregate gate not yet on the head) never counts as passing.

/** Legacy code review's commit status: a mirror for people, never a check here (the verdict comes from `review:gate`). */
const REVIEW_STATUS = "aidenhq/review";
/** Code review's verdict on the head; `unchecked` judges only GitHub's side (it never makes a merge). */
export type Review = { verdict: "pass" } | { verdict: "wait"; reasons: string[] } | "unchecked";
/** What `decide` says of a PR that merges on GitHub's side when code review was not asked. */
export const UNCHECKED = "code review's verdict was not asked";
/** The checks approval-carry posts: the required one, and its observe twin. */
const APPROVAL_CHECK = "aidenhq/approval-holds";
const APPROVAL_OBSERVE = "aidenhq/approval-holds (observe)";
/** The aggregate check a repository's CI may end with (the product's `ci-required`), and its other own spellings. */
const GATE_CHECK = "ci-required";
const GATE_CHECK_NAMES = new Set([GATE_CHECK, "nightly-required", "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'"]);
const isGateCheck = (name: string | null | undefined): boolean => !!name && GATE_CHECK_NAMES.has(name);
/** The gate spellings a pull_request run posts (its static name and the raw `name:` expression a cancelled run leaves), never the scheduled run's `nightly-required`: a scheduled pass is not the PR's aggregate. What "the PR's gate is coming" tests. */
const PR_GATE_NAMES = new Set([GATE_CHECK, "github.event_name == 'schedule' && 'nightly-required' || 'ci-required'"]);
const isPrGateCheck = (name: string | null | undefined): boolean => !!name && PR_GATE_NAMES.has(name);
/** The label `pr_hold` puts on a PR to hold it from every automatic merge. */
export const HOLD_LABEL = "ship:stop";
/** GitHub treats label names as one whatever their case: `Ship:Stop` is the hold. A calling module may name a stop label of its own (`extra`): it holds too, and never lifts the default. */
export const isHold = (name: string, extra?: string): boolean => holdLabel(name, extra) !== undefined;
/** The stop label `name` is, spelled as the rule names it. */
export const holdLabel = (name: string, extra?: string): string | undefined => [HOLD_LABEL, extra].find((l) => l !== undefined && name.toLowerCase() === l.toLowerCase());

const Node = z.looseObject({
  __typename: z.string().optional(),
  databaseId: z.number().nullish(),
  name: z.string().nullish(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  startedAt: z.string().nullish(),
  completedAt: z.string().nullish(),
  context: z.string().nullish(),
  state: z.string().nullish(),
  description: z.string().nullish(),
  createdAt: z.string().nullish(),
  // Whether the base branch's rules (rulesets or branch protection) require this check for the PR; GitHub's own answer, never cached here.
  isRequired: z.boolean().nullish(),
});
type Node = z.infer<typeof Node>;
const Rollup = z.looseObject({ contexts: z.looseObject({ pageInfo: z.looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }).optional(), nodes: z.array(Node) }) }).nullish();
export type Rollup = z.infer<typeof Rollup>;

export const MergeState = z.looseObject({
  repository: z
    .looseObject({
      defaultBranchRef: z.looseObject({ name: z.string() }).nullish(),
      // The default branch's merge queue, when its rules require one.
      mergeQueue: z.looseObject({ id: z.string() }).nullish(),
      squashMergeAllowed: z.boolean().optional(),
      mergeCommitAllowed: z.boolean().optional(),
      rebaseMergeAllowed: z.boolean().optional(),
      pullRequest: z
        .looseObject({
          number: z.number(),
          state: z.string(),
          title: z.string().optional(),
          // Who opened it: the login and its kind (`Bot` for an App or a bot account; GraphQL logins carry no `[bot]` suffix).
          author: z.looseObject({ login: z.string(), __typename: z.string().optional() }).nullish(),
          maintainerCanModify: z.boolean().optional(),
          headRepository: z.looseObject({ nameWithOwner: z.string() }).nullish(),
          isDraft: z.boolean().optional(),
          isCrossRepository: z.boolean().optional(),
          headRefName: z.string().optional(),
          headRefOid: z.string(),
          baseRefName: z.string(),
          isInMergeQueue: z.boolean().optional(),
          mergeStateStatus: z.string().nullish(),
          // The PR's node id: what GitHub's enqueue names.
          id: z.string().optional(),
          reviewDecision: z.string().nullish(),
          reviewRequests: z.looseObject({ totalCount: z.number(), nodes: z.array(z.looseObject({ asCodeOwner: z.boolean().nullish() })).nullish() }).nullish(),
          mergeCommit: z.looseObject({ oid: z.string(), message: z.string() }).nullish(),
          // The open threads: the first hundred, and whether more follow (then the full read is made).
          reviewThreads: z.looseObject({ pageInfo: z.looseObject({ hasNextPage: z.boolean() }).optional(), nodes: z.array(z.looseObject({ id: z.string(), isResolved: z.boolean(), viewerCanResolve: z.boolean().optional(), path: z.string().nullish(), comments: z.looseObject({ nodes: z.array(z.looseObject({ fullDatabaseId: z.string().nullish(), author: z.looseObject({ login: z.string() }).nullish() })) }).optional() })) }).nullish(),
          labels: z.looseObject({ pageInfo: z.looseObject({ hasNextPage: z.boolean() }).optional(), nodes: z.array(z.looseObject({ name: z.string() })) }).nullish(),
          latestOpinionatedReviews: z.looseObject({ pageInfo: z.looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }).optional(), nodes: z.array(z.looseObject({ state: z.string(), author: z.looseObject({ login: z.string() }).nullish() })) }).nullish(),
          changedFiles: z.number().nullish(),
          files: z.looseObject({ pageInfo: z.looseObject({ hasNextPage: z.boolean() }), nodes: z.array(z.looseObject({ path: z.string(), changeType: z.string().nullish() })) }).nullish(),
          commits: z.looseObject({ nodes: z.array(z.looseObject({ commit: z.looseObject({ oid: z.string().nullish(), statusCheckRollup: Rollup }) })) }).nullish(),
          baseRef: z.looseObject({ target: z.looseObject({ oid: z.string().nullish(), statusCheckRollup: Rollup.optional() }).nullish() }).nullish(),
        })
        .nullish(),
    })
    .nullish(),
});
export type MergeState = z.infer<typeof MergeState>;
type Pr = NonNullable<NonNullable<MergeState["repository"]>["pullRequest"]>;

type Check = { name: string; status: string | null; kind: "run" | "status"; required?: boolean; rank?: number; ok: boolean; success: boolean; pending: boolean; skipped: boolean; at?: string };

const PASS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const PENDING = new Set(["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"]);
const kindOf = (n: Node): "run" | "status" => (n.__typename === "CheckRun" ? "run" : "status");
const statusOf = (n: Node): string | null => (kindOf(n) === "run" ? (n.status === "COMPLETED" ? (n.conclusion ?? null) : "PENDING") : (n.state ?? null));
const time = (v: string | null | undefined) => {
  const t = Date.parse(v ?? "");
  return Number.isNaN(t) ? undefined : t;
};
// A context's place in its name's history (higher is later): a run's id, else its start (never completion: a cancelled
// run finishes after its replacement starts); a status's creation. Never the rollup's node order.
const rankOf = (n: Node): number | undefined => (kindOf(n) === "status" ? time(n.createdAt) : (n.databaseId ?? time(n.startedAt) ?? time(n.completedAt)));

const rollupOf = (pr: Pr): Rollup => pr.commits?.nodes[0]?.commit.statusCheckRollup;

/** Every context in a rollup as a named check; `ok` counts neutral and skipped as passed, `success` only success. */
function contextChecks(rollup: Rollup): Check[] {
  return (rollup?.contexts.nodes ?? []).flatMap((n) => {
    const name = n.name ?? n.context;
    if (!name) return [];
    const status = statusOf(n);
    const rank = rankOf(n);
    const at = n.completedAt ?? n.createdAt;
    return [{ name, status, kind: kindOf(n), ...(typeof n.isRequired === "boolean" ? { required: n.isRequired } : {}), ...(rank === undefined ? {} : { rank }), ...(at ? { at } : {}), ok: status !== null && PASS.has(status), success: status === "SUCCESS", pending: status === null || PENDING.has(status), skipped: status === "SKIPPED" }];
  });
}

/** The checks that gate a merge: the ones the base branch requires, informational ones (a non-required red `legacy-tree`) apart. A branch that requires none, or checks GitHub did not say, gates on every one. */
const gating = (checks: Check[]): Check[] => (checks.some((c) => c.required === true) ? checks.filter((c) => c.required !== false) : checks);

/** One judgement per name and kind: each name's newest run and newest status (a tie, or one with no rank, all stay, so the worst counts). */
function latestChecks(checks: Check[]): Check[] {
  const out: Check[] = [];
  const groups = new Map<string, { top: number; items: Check[] }>();
  for (const c of checks) {
    if (c.rank === undefined) {
      out.push(c);
      continue;
    }
    const key = `${c.kind}\u0000${c.name}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { top: c.rank, items: [c] });
    else if (c.rank > g.top) groups.set(key, { top: c.rank, items: [c] });
    else if (c.rank === g.top) g.items.push(c);
  }
  for (const g of groups.values()) out.push(...g.items);
  return out;
}

/** The aggregate gate reporting it judged nothing: skipped or cancelled, under any of its spellings. GitHub counts a skip as a pass; nothing here does. */
const gateJudgedNothing = (c: Check) => isGateCheck(c.name) && (c.status === "SKIPPED" || c.status === "CANCELLED");

/** The runs that judged the head: a gate's skip or cancellation judged nothing, and a skip never replaces a real result of its name. A cancellation is no real result, so a newer skip over an older cancellation stands and the cancellation is no verdict; a name whose only run was cancelled keeps it (red, never pending). */
function judgedRuns(checks: Check[]): Check[] {
  const real = new Set(checks.filter((c) => !c.skipped && c.status !== "CANCELLED").map((c) => c.name));
  return checks.filter((c) => !gateJudgedNothing(c) && !(c.skipped && real.has(c.name)));
}

function judgedCheck(checks: Check[], name: string): Check | undefined {
  const same = checks.filter((c) => (name === GATE_CHECK ? isGateCheck(c.name) : c.name === name));
  const judged = latestChecks(judgedRuns(same));
  if (judged.length) return judged.find((c) => !c.ok && !c.pending) ?? judged.find((c) => c.pending) ?? judged[0];
  return latestChecks(same).find((c) => c.pending);
}

const IMAGE_FILE = /(^|\/)(Dockerfile|Containerfile)[^/]*$|\.dockerfile$/i;
/** Whether the rule reads the PR's whole file list: only when its `image-scan` was skipped. Paging a huge PR's files (up to
 *  GitHub's 3,000, 30 reads) for any other PR would only spend the reader's time. */
export function readsFiles(pr: Pr): boolean {
  const reports = contextChecks(rollupOf(pr)).filter((c) => c.name === "image-scan");
  const real = reports.filter((c) => c.status === "SUCCESS");
  return latestChecks(real.length ? real : reports).some((c) => c.skipped);
}

/** `image-scan` skipped on a PR that changes an image definition, or whose file list was cut: nothing was scanned. */
function skippedImageScan(pr: Pr): boolean {
  if (!readsFiles(pr)) return false;
  if (!pr.files || pr.files.pageInfo.hasNextPage) return true;
  return pr.files.nodes.some((f) => IMAGE_FILE.test(f.path) && f.changeType !== "DELETED");
}

const names = (r: Rollup) => (r?.contexts.nodes ?? []).map((n) => n.name ?? n.context);

/** Whether a rollup carries the PR's aggregate gate: `decide` reads a base rollup only when the head lacks it. */
export const hasPrGate = (r: Rollup): boolean => names(r).some((n) => isPrGateCheck(n));

/** The merge method: squash, then merge commit, then rebase, as the repository allows. */
function mergeMethod(s: MergeState): "squash" | "merge" | "rebase" | undefined {
  const r = s.repository;
  if (r?.squashMergeAllowed) return "squash";
  if (r?.mergeCommitAllowed) return "merge";
  if (r?.rebaseMergeAllowed) return "rebase";
  return undefined;
}

/**
 * How the PR's base branch merges, read from GitHub beside the merge state. `queue`: the base's rules require its merge
 * queue, so the queue (GitHub's `enqueuePullRequest`) is the only way in. `parent`: for a PR on another branch, the PR whose head
 * that branch is (a stack): still open, merged into the default branch, or neither.
 */
export type Path = { queue: boolean; parent?: { kind: "open" | "merged"; number: number } | { kind: "none" } };
export type Decision =
  | { do: "merge"; method: "squash" | "merge" | "rebase"; via: "direct" | "queue" }
  | { do: "wait"; why: string; retarget?: string; approval?: true; appApprove?: false; settling?: true }
  | { do: "done" | "fail"; why: string };

/** The one readiness rule for a merge at `head`. */
export function decide(s: MergeState, head: string, review: Review, path: Path = { queue: false }, stopLabel?: string): Decision {
  const pr = s.repository?.pullRequest;
  if (!pr) return { do: "fail", why: "not found on GitHub" };
  if (pr.state === "MERGED") return pr.headRefOid === head ? { do: "done", why: "already merged" } : { do: "fail", why: `merged by someone else at \`${pr.headRefOid.slice(0, 12)}\`, not the asked head` };
  if (pr.state !== "OPEN") return { do: "fail", why: "closed" };
  const def = s.repository?.defaultBranchRef?.name;
  if (!def || pr.baseRefName !== def) {
    // A stack: it waits on the PR whose branch it stands on, and moves onto the default branch once that one merged there.
    const p = path.parent;
    if (def && p?.kind === "open") return { do: "wait", why: `stacked on #${p.number}: it waits until #${p.number} merges` };
    if (def && p?.kind === "merged") return { do: "wait", why: `#${p.number}, the pull request it was stacked on, merged: retarget it onto \`${def}\` (pr_retarget), then bring \`${def}\` into it before it merges`, retarget: def };
    return { do: "fail", why: `based on \`${pr.baseRefName}\`, not the default branch \`${def ?? "?"}\`: retarget it and ask for its merge again` };
  }
  if (pr.headRefOid !== head) return { do: "fail", why: `its head moved (now \`${pr.headRefOid.slice(0, 12)}\`): ask for its merge at the new head once its checks are green` };
  if (pr.isInMergeQueue) return { do: "wait", why: "it is in the merge queue" };
  if (pr.latestOpinionatedReviews?.pageInfo?.hasNextPage) return { do: "fail", why: "more than 100 reviews on it, so a change request can't be ruled out" };
  if (pr.reviewDecision === "CHANGES_REQUESTED" || (pr.latestOpinionatedReviews?.nodes ?? []).some((r) => r.state === "CHANGES_REQUESTED")) return { do: "fail", why: "changes are requested on it" };
  if (pr.isDraft) return { do: "fail", why: "it is a draft" };
  if (pr.labels?.pageInfo?.hasNextPage) return { do: "fail", why: "more than 100 labels on it, so a hold can't be ruled out" };
  const hold = (pr.labels?.nodes ?? []).map((l) => holdLabel(l.name, stopLabel)).find((l) => l !== undefined);
  if (hold) return { do: "wait", why: `it carries the \`${hold}\` label: merged once the label is removed` };
  const rollup = rollupOf(pr);
  if (rollup?.contexts.pageInfo?.hasNextPage) return { do: "fail", why: "more than 100 checks on its head, so not all of them can be read" };
  // The observe twin of the approval check never gates (neutral, or in progress while the module judges); the required one gates when it failed.
  const all = contextChecks(rollup).filter((c) => !(c.name === REVIEW_STATUS && c.kind === "status") && c.name !== APPROVAL_OBSERVE);
  // The base is read only to tell whether an aggregate gate is still to come on a head that lacks it.
  if (!all.some((c) => isPrGateCheck(c.name)) && pr.baseRef?.target?.statusCheckRollup?.contexts.pageInfo?.hasNextPage) return { do: "fail", why: "more than 100 checks on its base, so its aggregate gate can't be ruled out" };
  // The base's rollup has the PR's aggregate gate and the head's does not yet: its jobs are still running. A scheduled run's `nightly-required` on either is not the PR's gate.
  const gateComing = names(pr.baseRef?.target?.statusCheckRollup).some((n) => isPrGateCheck(n)) && !all.some((c) => isPrGateCheck(c.name));
  const named = latestChecks(judgedRuns(gating(all)));
  if (!named.length) return { do: "wait", why: "no checks on its head yet" };
  // Check names are set by whoever can push to the repo: counted, never quoted.
  const red = named.filter((c) => !c.ok && !c.pending);
  if (red.length) return { do: "fail", why: `${red.length} check(s) failed on its head` };
  // A pending approval check is GitHub's required-check rule's to hold and approval-carry's verdict's (Ship asks it): a module turned off mid-judge never finishes it.
  if (gateComing || named.some((c) => c.pending && c.name !== APPROVAL_CHECK)) return { do: "wait", why: "checks are still running on its head" };
  if (all.some((c) => isGateCheck(c.name)) && !judgedCheck(all, GATE_CHECK)) return { do: "wait", why: "the aggregate that judged its head was superseded; waiting for the run that replaces it (`ci-required`)" };
  if (skippedImageScan(pr)) return { do: "fail", why: "it changes an image but its image-scan check was skipped" };
  if (review !== "unchecked" && review.verdict === "wait") return { do: "wait", why: `code review: ${review.reasons.join("; ").replace(/`/g, "'").slice(0, 400) || "its verdict on this head is not in yet"}` };
  const method = mergeMethod(s);
  if (!method) return { do: "fail", why: "the repository allows no merge method" };
  const merge: Decision = review === "unchecked" ? { do: "wait", why: UNCHECKED } : { do: "merge", method, via: path.queue ? "queue" : "direct" };
  switch (pr.mergeStateStatus) {
    case "DIRTY":
      return { do: "fail", why: `it conflicts with \`${def}\`: merge \`${def}\` into it and ask for its merge again` };
    case "BEHIND":
      return { do: "fail", why: `it is behind \`${def}\`: merge \`${def}\` into it and ask for its merge again` };
    // Only an informational (non-required) or advisory context isn't green: every gating one is, above.
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE":
      return merge;
    // BLOCKED, or a state GitHub has not worked out (UNKNOWN), with every gate above green. Its rules ask for an approving review: the
    // App's approval (Ship's `pr_approve`, where the repo's settings allow it) or a person's. On a merge-queue branch a direct merge
    // always reads BLOCKED: entering the queue is the path, and GitHub's refusal of it is its own answer.
    default:
      // Outside the queue path, a code-owner request with no review decision says one is required, whether GitHub reads BLOCKED or has not worked its state out (UNKNOWN).
      const codeOwnerReview = !path.queue && (pr.mergeStateStatus === "BLOCKED" || pr.mergeStateStatus === "UNKNOWN") && pr.reviewDecision === null && (pr.reviewRequests?.nodes ?? []).some((r) => r?.asCodeOwner === true);
      if ((pr.reviewDecision === "REVIEW_REQUIRED" || codeOwnerReview) && review !== "unchecked") {
        // An UNKNOWN read has not confirmed the code-owner request is the branch rule, so it waits on a person but must not authorize
        // the App's approval (`appApprove: false`): a review posted on a head GitHub later calls DIRTY would still stand on it.
        if (codeOwnerReview && pr.mergeStateStatus === "UNKNOWN") {
          return { do: "wait", why: "a code owner's approving review is requested on its head, and GitHub has not worked out its merge state yet", approval: true, appApprove: false };
        }
        const codeOwnerOnly = codeOwnerReview && pr.reviewDecision !== "REVIEW_REQUIRED";
        return { do: "wait", why: codeOwnerOnly ? "its branch rules need a code owner's approving review on its head" : "its branch rules need an approving review on its head", approval: true };
      }
      if (path.queue) return merge;
      // Otherwise GitHub computes its merge state lazily and reads it stale for a while after the base moved: a wait that clears by
      // itself (`settling`, read again on a short backoff), never a failure. Not a merge either: a merge sent as an identity that
      // may bypass the branch rules (an admin's sign-in where the App isn't installed) would skip a required check no rollup shows yet.
      return review === "unchecked" ? merge : { do: "wait", why: `GitHub has not said it can merge it yet (it reads ${pr.mergeStateStatus ?? "UNKNOWN"})`, settling: true };
  }
}

/** A PR head's checks by name as the merge rule judges them (each name's newest run that judged the head), as pr_state shows them; `required: false` marks an informational one (the base branch does not require it), which no merge waits on. `key` names the entry across a check run and a status context of the same name, so a page cursor resumes after exactly the entry it names. The aggregate gate with no run that judged the head (its newest was skipped or cancelled, no run replacing it) is shown pending: `decide` waits on it, so a reader that only looks at `checks` (Ship's CI facts) must see a check still to finish, never a green head. */
type NamedCheck = { key: string; name: string; status: string | null; required?: false };
export function checksOf(pr: Pr): NamedCheck[] {
  const all = contextChecks(rollupOf(pr)).filter((c) => !(c.name === REVIEW_STATUS && c.kind === "status"));
  const gates = new Set(gating(all));
  const named: NamedCheck[] = latestChecks(judgedRuns(all)).map((c) => ({ key: `${c.kind}:${c.name}`, name: c.name, status: c.status ?? null, ...(gates.has(c) ? {} : { required: false as const }) }));
  // The aggregate is unsettled exactly when some spelling is on the head and no run of it survived judgement (judgedCheck's undefined).
  if (all.some((c) => isGateCheck(c.name)) && !judgedCheck(all, GATE_CHECK)) named.push({ key: `run:${GATE_CHECK}`, name: GATE_CHECK, status: "PENDING" });
  return named;
}
