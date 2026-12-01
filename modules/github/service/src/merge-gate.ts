// The code host's merge gate: whether an approved merge record's PR merges now, from GitHub's view of it. One decision per PR
// (`decide`); merges.ts polls, merges and reports. A PR merges only when it is open on the default branch, at the head the
// record bound (only our own repos: agents org and product; the approved record is the review), every named
// check is green on that head (on a repo code review gates, its `aidenhq/review` status too) and GitHub can merge it (the default branch's own CI is no wait: the next merge may be its fix).
// Anything else waits (with no
// time limit: merges.ts) or fails with the reason: nothing here updates, rebases, retargets,
// re-runs or forces. A moved head, a moved base (behind, conflicts) or a red check goes back to the PR's own path, which asks
// for a new merge at its new head. Missing evidence (no checks, a truncated page of checks, the base's aggregate gate
// check not yet on the head) never counts as passing.

import { CODE_REVIEW_STATUS, GATE_CHECK, POLICY_CHECK, contextChecks, contextStatus, gateJudgedNothing, judgedOnHead, judgedSomething, latestChecks, namedChecks, newestGateSkipped, skippedImageScan } from "./aidenhq-sdk/checks.ts";
import type { ReviewGate } from "./review-gate.ts";

/** A check on a head, by name (service.ts checksAt, checks.ts namedChecks): `kind` and `rank` are what pick the newest of a name. */
export type NamedCheck = { name?: string; kind?: "run" | "status"; rank?: number; ok?: boolean; success?: boolean; pending?: boolean; skipped?: boolean; status?: string | null; at?: string };
export type Verdict = Awaited<ReturnType<ReviewGate>>;

/** The one product-merge eligibility rule (owner, 2026-11-23), used when planning (plan.ts) and again right before the merge (merges.ts): the product repo, `ci-required` successful on this exact head, and code review's real pass (an ungated repo or a wait is not one). Eligible, a product merge skips the AI reviewer. */
export function productMergeEligible(p: { repo: string; head: string; checks: NamedCheck[]; verdict: Verdict | undefined; productRepo: string }): boolean {
  const same = String(p.repo).toLowerCase() === String(p.productRepo ?? "").toLowerCase() && Boolean(p.productRepo);
  // Success itself: a neutral or skipped gate is no pass for a merge that skips the reviewer. The gate's newest run that judged the head decides (judgedCheck): a superseded cancelled run never blocks, an older pass never hides a later red one, an edit's skip is no verdict. A check run and a status sharing the gate's name are two judgements; the worst counts. The `policy` run an edit made is part of the verdict too, so a bad title fails here.
  const gate = headChecks(p.checks.filter((c) => c.name === GATE_CHECK));
  const judged = judgedCheck(p.checks, GATE_CHECK);
  const title = editedTitleCheck(p.checks);
  const ci = gate.length > 0 && judged?.success === true && !judged.pending && (!title || (title.success === true && !title.pending));
  // A pass with no mandatory review behind it (a tier that needs none) is no pass for a merge that skips the AI reviewer.
  return same && Boolean(p.head) && ci && Boolean(p.verdict && "pass" in p.verdict && p.verdict.pass === true && !p.verdict.unreviewed);
}

type Json = any;

/** One judgement per check name on a head, as branch protection makes it: each name's newest run and newest status (sharing a name are two judgements; the worst holds). `rank` (checks.ts contextRank) decides the newest, never the rollup's node order: an edited PR starts a new run that cancels the old one, whose cancelled check stays on the head forever. */
export function headChecks<T extends NamedCheck>(checks: T[]): T[] {
  return latestChecks(checks);
}

/** The wait while code review hasn't written its status on a gated head (merges.ts keys it as the review's wait). */
export const REVIEW_WAIT = "waiting for code review's verdict on its head";

/** The label that holds a PR from every automatic merge (ship's default stop label; `aidenhq publish --hold` puts it on). */
export const HOLD_LABEL = "ship:stop";

export const PR_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    defaultBranchRef { name }
    squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
    pullRequest(number: $number) {
      id number title body url state isDraft labels(first: 30) { nodes { name } } reviewDecision mergeStateStatus headRefOid headRefName baseRefOid isCrossRepository baseRefName authorAssociation
      mergedAt mergedBy { login } mergeCommit { oid message }
      files(first: 100) { pageInfo { hasNextPage endCursor } nodes { path changeType } }
      latestOpinionatedReviews(first: 30) { nodes { fullDatabaseId state authorCanPushToRepository author { __typename login } commit { oid } } }
      reviewRequests(first: 30) { nodes { asCodeOwner requestedReviewer { __typename ... on Team { combinedSlug } ... on User { login } } } }
      isInMergeQueue mergeQueueEntry { headCommit { oid } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { pageInfo { hasNextPage } nodes { __typename ... on CheckRun { databaseId name status conclusion startedAt completedAt } ... on StatusContext { context state description createdAt } } } } } } }
      baseRef { target { ... on Commit { statusCheckRollup { state contexts(first: 100) { pageInfo { hasNextPage } nodes { __typename ... on CheckRun { databaseId name status conclusion startedAt completedAt } ... on StatusContext { context state createdAt } } } } } } }
    }
  }
}`;

/** One page of a PR's files past the first (`files(first: 100, after: $after)`, the cursor the first read answered): only a PR whose list GitHub cut asks for it. */
export const PR_FILES_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid baseRefOid
      files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path changeType } }
    }
  }
}`;

/** Every file of a PR: the page the PR read carried plus each following page while `hasNextPage`. `page` reads one by cursor and throws when it can't, so a failed read never answers from a partial list; a cut page with no cursor is no answer either (none would re-read page one). */
export async function allPrFiles<T extends { pageInfo?: Json; nodes?: Json[] }>(first: T, page: (after: string) => Promise<T>): Promise<{ pageInfo: { hasNextPage: false }; nodes: Json[] }> {
  const nodes = [...(first?.nodes ?? [])];
  let info = first?.pageInfo ?? {};
  for (let n = 0; info.hasNextPage; n++) {
    if (n >= 100) throw new Error("GitHub GraphQL: the pull request's file list did not end");
    const after = info.endCursor;
    if (!after) throw new Error("GitHub GraphQL: the pull request's file list is cut with no cursor to page from");
    const next = await page(after);
    if (!next || typeof next !== "object" || !Array.isArray(next.nodes) || !next.pageInfo) throw new Error("GitHub GraphQL: a page of the pull request's files is missing");
    nodes.push(...next.nodes);
    info = next.pageInfo;
  }
  return { pageInfo: { hasNextPage: false }, nodes };
}

const FAILING = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

/** The aggregate gate check a repo's CI may end with (the product's `ci-required`): it appears only once its jobs finish, so a head can look green before it. When the base's rollup has it, a head without it is pending. */
const hasGate = (rollup: Json) => (rollup?.contexts?.nodes ?? []).some((n: Json) => (n.name ?? n.context) === GATE_CHECK);
export function withGate(data: Json) {
  const pr = data?.repository?.pullRequest;
  if (pr?.state && pr.state !== "OPEN") return data;
  const head = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  if (!head || !hasGate(pr?.baseRef?.target?.statusCheckRollup) || hasGate(head)) return data;
  head.contexts = { ...(head.contexts ?? {}), nodes: [...(head.contexts?.nodes ?? []), { __typename: "CheckRun", name: GATE_CHECK, status: "QUEUED", conclusion: null }] };
  return data;
}

/** The merge method: squash, then merge commit, then rebase, as the repository allows. */
export function mergeMethod(repo: Json) {
  if (repo.squashMergeAllowed) return "squash";
  if (repo.mergeCommitAllowed) return "merge";
  if (repo.rebaseMergeAllowed) return "rebase";
  return undefined;
}

/** What to do next with a PR. The merge queue's records use `merge`, `done`, `wait` and `fail`; the rest are ship's. */
export type Action = "wait" | "repair" | "fix_ci" | "fix_review" | "approve" | "enqueue" | "merge" | "done" | "stall" | "fail";
/** Ship's view of an adopted PR, which only ship knows: `queue`: its branch merges through the merge queue (mergePath); `approve`: ship may post the App's approval now (its `approve` setting and code review's pass for this head, ship's call); `required`: the check names the target branch's rules require (requiredChecks), plus code review's `aidenhq/review` status on a repo it gates (the caller adds it, whatever the ruleset says): only those are judged, none required is green; a red review status is a fix_review, one not reported yet a wait; `checks`: every check on the head, every page. */
export type ShipContext = { queue: boolean; approve: boolean; /** The review ids ship's approve write made as the App on this PR (approvals.ts): only those App approvals count. */ mine?: string[]; required: string[]; checks: NamedCheck[]; /** The open PR whose head branch this PR's base is (a stack): it waits on that PR. */ stackedOn?: number; /** Members' review comments nobody has answered (member-comments.ts): open like findings. */ comments?: boolean };

/** The title the head's newest `policy` run judged, always: the title isn't part of the commit, so the aggregate's verdict on it goes stale when the title changes. An edit running only `policy` posts the newest title check, which holds even when the full run posts a newer `ci-required` (it judged the title before the edit). A skipped or cancelled `policy` judged nothing (undefined). */
export function editedTitleCheck(checks: NamedCheck[]): NamedCheck | undefined {
  const titles = headChecks(checks.filter((c) => c.name === POLICY_CHECK && judgedSomething(c)));
  return titles.find((c) => !(c.ok ?? c.success) && !c.pending) ?? titles.find((c) => c.pending) ?? titles[0];
}

/** A required name's newest run that actually judged the head, never a gate that skipped or was cancelled (gateJudgedNothing). A name whose every run is like that has no judgement (undefined): the caller waits rather than read a superseded pass or a cancellation's red as this head's result. */
export function judgedCheck<T extends NamedCheck>(checks: T[], name: string): T | undefined {
  const same = checks.filter((c) => c.name === name);
  // A gate that skipped or was cancelled is dropped before the newest of its kind is taken, so the next-newest real run stands in; a check run and a status sharing a name stay separate judgements (headChecks) and the worst counts.
  const judged = headChecks(same.filter((c) => !gateJudgedNothing(c)));
  if (judged.length) return judged.find((c) => !(c.ok ?? c.success) && !c.pending) ?? judged.find((c) => c.pending) ?? judged[0];
  // Nothing judged it but the gate: still running when any run of the name is pending, else the replacement run has to come.
  return headChecks(same).find((c) => c.pending);
}

/** How long after the head's last check GitHub's BLOCKED may still be its merge state catching up. */
export const SETTLE_MS = 2 * 60_000;

/** The one readiness rule: what to do with one PR from `data` (PR_QUERY's answer, withGate applied) and its bound `head`. Without `ship` it is the merge queue's for an approved record: { do: "merge" | "done" | "wait" | "fail", why }, with code review's status required where `gated` (red fails, none waits); only our own repos and listed ones reach it, so the record is the review. With `ship` (an adopted PR) it never fails what a round can move (a conflict is a repair, red is a fix, a missing review is a wait), judges only the required checks (code review's status among them where it gates the repo), and an approval on the head only where GitHub asks for one. A PR on a non-default base waits for ship, said each pass and never stored: on the PR whose branch it stands on (a stack, which ship retargets once that PR merges), else as unsupported. */
export function decide(data: Json, head: string, ship?: ShipContext, noChecksOk = false, gated = false): { do: Action; why?: string } {
  const pr = data?.repository?.pullRequest;
  if (!pr) return { do: "fail", why: "not found on GitHub" };
  if (pr.state === "MERGED") return pr.headRefOid === head ? { do: "done", why: "already merged" } : { do: "fail", why: `merged by someone else at \`${String(pr.headRefOid).slice(0, 12)}\`, not the approved head` };
  if (pr.state !== "OPEN") return { do: "fail", why: "closed" };
  const def = data.repository.defaultBranchRef?.name;
  if (!def || pr.baseRefName !== def) return ship ? { do: "wait", why: ship.stackedOn ? `waiting on #${ship.stackedOn}` : `non-default base unsupported (\`${pr.baseRefName}\`)` } : { do: "fail", why: `based on \`${pr.baseRefName}\`, not the default branch \`${def}\`: retarget it and ask for its merge again` };
  if (pr.headRefOid !== head) return { do: "fail", why: `its head moved since the merge was approved (now \`${String(pr.headRefOid).slice(0, 12)}\`): for an agent's PR the queue files its merge again at the new head once its checks are green, so there is nothing to do; any other PR needs a new merge request` };
  const states = (pr.latestOpinionatedReviews?.nodes ?? []).map((r: Json) => r.state);
  if (pr.reviewDecision === "CHANGES_REQUESTED" || states.includes("CHANGES_REQUESTED")) return { do: ship ? "fix_review" : "fail", why: "changes are requested on it" };
  if (pr.isDraft) return { do: ship ? "wait" : "fail", why: "it is a draft" };
  if (pr.labels?.nodes?.some((l: Json) => l.name === HOLD_LABEL)) return { do: "wait", why: `it carries the \`${HOLD_LABEL}\` label: merged once the label is removed` };
  if (ship && pr.isInMergeQueue) return { do: "wait", why: "in the merge queue" };
  // A conflict or a branch behind comes first for ship: checks on a conflicted PR may never run until it is repaired.
  if (ship && (pr.mergeStateStatus === "DIRTY" || pr.mergeStateStatus === "BEHIND")) return { do: "repair", why: pr.mergeStateStatus === "DIRTY" ? `it conflicts with \`${def}\`` : `it is behind \`${def}\`` };
  // Code review's status, where it gates (`gated`, or ship's required list naming it): its own report on the head, never a check run a
  // repo's job named the same.
  const reviewed = (checks: NamedCheck[]) => headChecks(checks.filter((c) => c.name === CODE_REVIEW_STATUS && c.kind === "status"));
  const review = ship ? (ship.required.includes(CODE_REVIEW_STATUS) ? reviewed(ship.checks) : undefined) : gated ? reviewed(contextChecks(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup)) : undefined;
  if (ship) {
    // Only required checks: an optional red check doesn't hold the PR, a required one not reported yet is running. Each name is judged by its newest run (headChecks): a name whose only runs were cancelled stays red rather than looking still running; a check run and a status sharing a name are separate judgements, the worst counts. An edit's run plans no suite, so its `ci-required` and every job check are skips newer than the run that tested the head: judgedOnHead drops those and keeps the reports that judged the head (the edit's `policy` run included), so an invalid title edited after a green head is still a required red and a real failure still fails.
    const onHead = judgedOnHead(ship.checks);
    const ci = ship.required.filter((name) => name !== CODE_REVIEW_STATUS);
    const judged = ci.map((name) => ({ name, check: judgedCheck(onHead, name) }));
    const title = editedTitleCheck(ship.checks);
    if (title && !(title.ok ?? title.success) && !title.pending) return { do: "fix_ci", why: "the title edited after the head's last CI run does not pass the Conventional Commit check" };
    const red = judged.filter(({ check: c }) => c && !(c.ok ?? c.success) && !c.pending);
    if (red.length) return { do: "fix_ci", why: `${red.length} required check(s) failed on its head` };
    // A required gate whose only report on this head was skipped or cancelled judged nothing (judgedCheck's undefined): the replacing run decides, never the earlier result nor a cancellation.
    const superseded = judged.filter((c) => !c.check);
    if (superseded.length) return { do: "wait", why: `the aggregate that judged its head was superseded; waiting for the run that replaces it (${superseded.map((c) => `\`${String(c.name).replace(/`/g, "")}\``).join(", ")})` };
    // An edit's `policy` run is the newest title check: still running is a wait, as any required check in flight is.
    if (title?.pending) return { do: "wait", why: "the title check the edit re-ran is still running" };
    // A required name nothing reported on this head (renamed, path-filtered) is named: GitHub won't merge until it reports.
    const missing = ci.filter((name) => !ship.checks.some((c) => c.name === name));
    if (missing.length && !ship.checks.some((c) => c.pending)) return { do: "wait", why: `required check(s) never reported on its head: ${missing.map((m) => `\`${m.replace(/`/g, "")}\``).join(", ")} (a person reruns or fixes the workflow)` };
    if (judged.some((c) => c.check?.pending)) return { do: "wait", why: "required checks are still running on its head" };
  } else {
    // A red review is said first: on a repo with no CI, "no checks yet" would hide what to do.
    if (review?.some((c) => !c.pending && !(c.ok ?? c.success))) return { do: "fail", why: `code review: ${reviewWords(pr) ?? "its status is red on its head"}` };
    const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
    if (rollup?.contexts?.pageInfo?.hasNextPage) return { do: "fail", why: "more than 100 checks on its head, so not all of them can be read" };
    // Each name by its newest run (headChecks), as GitHub's branch protection does: a superseded run's check stays on the head forever. A name whose only runs were cancelled passes nothing and doesn't wait: it is red.
    const all = namedChecks(rollup);
    // An edit's run plans no suite (aggregate and job checks are skips): judgedOnHead drops them and keeps the reports that judged the head (the edit's `policy` run included) before the newest is taken, so a skip never reads as a pass nor a superseded real failure as green.
    const named = headChecks(judgedOnHead(all));
    // A repo with no checks never reports one: the caller says nothing is coming (noChecksOk), and the rest of the gate still runs.
    if (!named.length && !noChecksOk) return { do: "wait", why: "no checks on its head yet" };
    // Check names are set by whoever can push to the repo: counted, never quoted.
    const red = named.filter((c) => !c.ok && !c.pending);
    if (red.length) return { do: "fail", why: `${red.length} check(s) failed on its head (\`gh pr checks ${pr.number}\` names them)` };
    if (named.some((c) => c.pending)) return { do: "wait", why: "checks are still running on its head" };
    // The newest aggregate judged nothing and no run replaced it: nothing here is a pass.
    if (newestGateSkipped(all) && !judgedCheck(all, GATE_CHECK)) return { do: "wait", why: "the aggregate that judged its head was superseded; waiting for the run that replaces it (`ci-required`)" };
  }
  if (skippedImageScan(pr)) return { do: ship ? "fix_ci" : "fail", why: "it changes an image but its image-scan check was skipped" };
  // Code review gates the repo: its final status on the head is the review. Red (open findings, or a review that couldn't run) is the
  // PR's to repair, with the status's own words; none yet is a wait (GitHub shows the required check as expected meanwhile).
  if (review) {
    const red = review.find((c) => !c.pending && !(c.ok ?? c.success));
    if (red) return { do: ship ? "fix_review" : "fail", why: `code review: ${reviewWords(pr) ?? "its status is red on its head"}` };
    if (!review.length || review.some((c) => c.pending)) return { do: "wait", why: REVIEW_WAIT };
  }
  // Members' open review comments (owner, 2026-11-26) stand where findings do: the PR is fixed before it is approved or merged.
  if (ship?.comments) return { do: "fix_review", why: "members have open review comments on it" };
  // An approval on the head is needed only where GitHub's rules ask for a review (reviewDecision set); elsewhere the hand-off and code review suffice. It must be on this exact head: GitHub keeps an earlier commit's approval as APPROVED when stale ones aren't dismissed.
  if (ship && (pr.reviewDecision === "REVIEW_REQUIRED" || pr.reviewDecision === "APPROVED") && !approvedAt(pr, head, ship.mine)) {
    return ship.approve ? { do: "approve", why: "ready, and no approval on its head yet" } : { do: "wait", why: pr.reviewDecision === "APPROVED" ? "its approval is on an earlier commit: someone with write access approves this head" : reviewWait(pr) };
  }
  switch (pr.mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE": { // only an advisory context isn't green: every named one is, above
      return ship ? { do: ship.queue ? "enqueue" : "merge", why: "ready" } : { do: "merge" };
    }
    case "DIRTY":
      return { do: "fail", why: `it conflicts with \`${def}\`: merge \`${def}\` into it and ask for its merge again` };
    case "BEHIND":
      return { do: "fail", why: `it is behind \`${def}\`: merge \`${def}\` into it and ask for its merge again` };
    case "BLOCKED": {
      if (!ship) {
        // GitHub reads BLOCKED for a few seconds after the head's last check lands (see below): a merge filed then waits, judged again.
        const landed = Math.max(0, ...(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []).map((c: Json) => Date.parse(c.completedAt ?? c.createdAt ?? "") || 0));
        if (Date.now() - landed < SETTLE_MS) return { do: "wait", why: "GitHub is still working out whether it can merge" };
        return { do: "fail", why: "GitHub won't merge it (blocked by a branch rule)" };
      }
      // With the head's approval in, a code owner (or another required review) is what GitHub still waits for.
      if (pr.reviewDecision === "REVIEW_REQUIRED") return { do: "wait", why: reviewWait(pr) };
      // On a merge-queue branch a direct merge is always blocked (the queue is the path), and everything above has passed: the
      // enqueue is the judge, and GitHub's refusal (a thread to resolve, a signature) is a hold with its reason (queue.ts). The
      // queue tests the merged tree itself.
      if (ship.queue) return { do: "enqueue", why: "ready" };
      // GitHub also reports BLOCKED while a check still runs on the head even when every required check is green (a duplicate workflow run's jobs in flight): the required guard judges only `ship.required`, so the whole head is judged here by its newest run per name and any pending check is a wait. Code review's *status* on a repo it doesn't gate (commit status API) is advisory: GitHub doesn't hold a merge for it; a check run sharing its name is the repo's own job and still holds.
      const advisory = (c: NamedCheck) => c.kind === "status" && c.name === CODE_REVIEW_STATUS && !review;
      const held = headChecks(ship.checks).filter((c) => !advisory(c));
      if (held.some((c) => c.pending)) return { do: "wait", why: "checks are still running on its head" };
      // GitHub works out the merge state a few seconds after the head's last check lands and reads BLOCKED meanwhile (#2073: a stall 4 s after `ci-required` passed, cleared 18 s later): a wait, judged again. Every report on the head counts (all pages, superseded runs too), code review's status only where the branch requires it.
      const landed = Math.max(0, ...ship.checks.filter((c) => !advisory(c)).map((c) => Date.parse(c.at ?? "") || 0));
      if (Date.now() - landed < SETTLE_MS) return { do: "wait", why: "GitHub is still working out whether it can merge" };
      // Any other rule (conversations to resolve, signed commits, a deployment) is one ship doesn't handle: a visible stall.
      return { do: "stall", why: "blocked by a branch rule ship doesn't handle" };
    }
    default:
      return { do: "wait", why: "GitHub is still working out whether it can merge" };
  }
}

/** Code review's own words on its status at the head (what unblocks it), from the PR's rollup where it lists them. */
function reviewWords(pr: Json): string | undefined {
  const s = (pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []).filter((n: Json) => n?.__typename === "StatusContext" && n.context === CODE_REVIEW_STATUS);
  const d = s.sort((a: Json, b: Json) => (Date.parse(b.createdAt ?? "") || 0) - (Date.parse(a.createdAt ?? "") || 0))[0]?.description;
  return d ? String(d).replace(/`/g, "'").slice(0, 200) : undefined;
}

/** The merge path from the branch's rules (GET /repos/{r}/rules/branches/{b}, every applying ruleset): the merge queue when one requires it, else the direct merge. */
export function mergePath(rules: unknown): "queue" | "direct" {
  return Array.isArray(rules) && rules.some((r: Json) => r?.type === "merge_queue") ? "queue" : "direct";
}

/** The checks the target branch requires: the rulesets' plus classic branch protection's (a 404 is none), by name. An empty list is a confirmed answer. */
export function requiredChecks(rules: unknown, classic?: Json): string[] {
  const named = new Set<string>();
  for (const r of Array.isArray(rules) ? rules : []) if (r?.type === "required_status_checks") for (const c of r.parameters?.required_status_checks ?? []) named.add(String(c.context));
  for (const c of classic?.contexts ?? []) named.add(String(c));
  for (const c of classic?.checks ?? []) named.add(String(c.context));
  return [...named];
}

/** Whether a person's or the App's approval stands on exactly this head: each reviewer's latest opinion (a later approval, change request or dismissal replaces an earlier one), on this commit, from someone who can push (only theirs count for GitHub's required review) or one ship's approve write made as the App (`mine`: approvals.ts), never another bot's or a review a box's App token posted. */
export const approvedAt = (pr: Json, head: string, mine: string[] = []) => (pr?.latestOpinionatedReviews?.nodes ?? []).some((r: Json) => r?.state === "APPROVED" && r.commit?.oid === head
  && (r.author?.__typename === "Bot" ? r.fullDatabaseId != null && mine.includes(String(r.fullDatabaseId)) : r.authorCanPushToRepository === true));

function reviewWait(pr: Json) {
  const owner = (pr?.reviewRequests?.nodes ?? []).find((r: Json) => r?.asCodeOwner)?.requestedReviewer;
  const who = owner?.combinedSlug ?? owner?.login;
  return who ? `waiting on code owner @${who}` : "waiting for required review";
}
