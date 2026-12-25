import { z } from "@aidenhq/core-sdk";

// The merge rule: whether a
// PR merges now, from GitHub's view of it (graphql/merge_state.graphql). Pure: no I/O. A PR merges only when it is open on
// the default branch, at the head the caller bound, every check that gates is green on that head (each name by its newest
// run, as branch protection judges it), code review's verdict passes that head (its `review:gate`, through the kernel), and
// GitHub can merge it. The checks that gate are the ones the base branch's rules require (branch protection and rulesets);
// where none can be read (a free plan's private repo), every check that reported on the head.
// Anything else waits or fails with the reason; nothing here updates, rebases or re-runs. Missing evidence (a truncated page
// of checks, a required check not yet reported on the head) never counts as passing.

/** Code review's commit status: a mirror for people, never a check here (the verdict comes from `review:gate`). */
const REVIEW_STATUS = "aidenhq/review";
/** Code review's verdict on the head; `unchecked` judges only GitHub's side (it never makes a merge). */
/** `reviewedHead`: the head code review's newest review covered, which may be older than the one that passes; absent when none did. */
export type Review = { verdict: "pass"; reviewedHead?: string | undefined } | { verdict: "wait"; reasons: string[] } | "unchecked";
/** What `decide` says of a PR that merges on GitHub's side when code review was not asked. */
export const UNCHECKED = "code review's verdict was not asked";
/** The checks approval-carry posts: the required one, and its observe twin. */
const APPROVAL_CHECK = "aidenhq/approval-holds";
const APPROVAL_OBSERVE = "aidenhq/approval-holds (observe)";
/** The label `pr_hold` puts on a PR to hold it from every automatic merge. */
export const HOLD_LABEL = "ship:stop";
/** The supply-chain exception files. A person approves any change to the source file; in the other, only an entry naming no
 *  security advisory: one that names an advisory merges on green checks and code review, and a removal needs no one. */
const SOURCE_EXCEPTIONS = ".github/supply-chain-source-exceptions.yaml";
export const EXCEPTIONS = ".github/supply-chain-exceptions.yaml";
const ADVISORY = /^(CVE-\d{4}-\d{4,}|GHSA(-[0-9a-z]{4}){3}|GO-\d{4}-\d{4,}|DSA-\d+-\d+)$/i;
const ENTRY_KEYS = new Set(["ecosystem", "package", "version", "digest", "sha", "advisory", "reason"]);

/** The lines the head adds to the exceptions file that could grant something (not blank, a comment or the list's key). */
function addedLines({ base, head }: { base: string; head: string }): string[] {
  const had = new Set(base.split("\n").map((l) => l.trim()));
  return head.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#") && !/^exceptions:( \[\])?$/.test(l) && !had.has(l));
}

/** Whether a line is a security-fix entry, split as CI's `readExceptions` splits it (ci template, best-version.ts). Anything
 *  else is not: another shape, a key that grants more (`owner`, `source`), one given twice, or a quote the split cut open. */
function namesAdvisory(line: string): boolean {
  const body = /^-\s*\{(.*)\}$/.exec(line)?.[1];
  if (body === undefined) return false;
  const e = new Map<string, string>();
  for (const kv of body.split(/,\s*(?=\w+:\s)/)) {
    const i = kv.indexOf(":");
    const key = kv.slice(0, i).trim();
    const value = kv.slice(i + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    if (i <= 0 || !ENTRY_KEYS.has(key) || e.has(key) || /^["']|["']$/.test(value)) return false;
    e.set(key, value);
  }
  return !!e.get("package") && !!e.get("version") && ADVISORY.test(e.get("advisory") ?? "");
}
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
          baseRefOid: z.string().optional(),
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
          // The changed paths: the source-exceptions file must change no other, and a cut list is refused rather than read as one.
          // A rename's source is not in `nodes` (GraphQL gives only the destination), so `previousPaths` fills it from REST.
          files: z
            .looseObject({
              pageInfo: z.looseObject({ hasNextPage: z.boolean() }).optional(),
              nodes: z.array(z.looseObject({ path: z.string(), changeType: z.string().nullish() })),
              previousPaths: z.array(z.string()).optional(),
              // The exceptions file's text at the merge base and at the head, read when the PR changes it; `reviewed`, at the older head
              // code review last reviewed.
              exceptions: z.object({ base: z.string(), head: z.string(), reviewed: z.string().optional() }).optional(),
            })
            .nullish(),
          // A writer's latest opinionated review: its head is the commit it judged, and a Bot is never the person who approves.
          latestOpinionatedReviews: z
            .looseObject({
              pageInfo: z.looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }).optional(),
              nodes: z.array(z.looseObject({ state: z.string(), commit: z.looseObject({ oid: z.string().nullish() }).nullish(), author: z.looseObject({ login: z.string(), __typename: z.string().nullish() }).nullish() })),
            })
            .nullish(),
          commits: z.looseObject({ nodes: z.array(z.looseObject({ commit: z.looseObject({ oid: z.string().nullish(), statusCheckRollup: Rollup }) })) }).nullish(),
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

/** A review's author is a person only when GitHub calls it a User (an App or bot account is a Bot) and its login carries no bot suffix. */
const person = (review: NonNullable<Pr["latestOpinionatedReviews"]>["nodes"][number]): boolean =>
  !!review.author && review.author.__typename !== "Bot" && !/\[bot\]$/i.test(review.author.login);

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

/** The checks that gate a merge: the ones the base branch requires (by its rules, each check by GitHub's own `isRequired`),
 *  informational ones (a non-required red `legacy-tree`) apart. A branch that requires none, or whose rules and checks GitHub
 *  did not say, gates on every one. */
function gating(checks: Check[], required: readonly string[] | undefined): Check[] {
  if (required?.length) return checks.filter((c) => c.required ?? required.includes(c.name));
  return checks.some((c) => c.required === true) ? checks.filter((c) => c.required !== false) : checks;
}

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

/** The runs that judged the head: a skip never replaces a real result of its name. A cancellation is no real result, so a newer skip over an older cancellation stands and the cancellation is no verdict; a name whose only run was cancelled keeps it (red, never pending). GitHub counts a skip as a pass, and so does this rule. */
function judgedRuns(checks: Check[]): Check[] {
  const real = new Set(checks.filter((c) => !c.skipped && c.status !== "CANCELLED").map((c) => c.name));
  return checks.filter((c) => !(c.skipped && real.has(c.name)));
}

/** The checks the base requires that no run on the head has reported: a required check that never reported has no rollup node,
 *  so it is still to come, never passed. A run of that name GitHub says is not the required one (another App's) reports nothing.
 *  Read over every context, the code review mirror included: a repo may require it, and once posted it has reported. */
function missingOf(rollup: Rollup, required: readonly string[] | undefined): string[] {
  const reported = new Set(contextChecks(rollup).filter((c) => c.required !== false).map((c) => c.name));
  return [...new Set(required ?? [])].filter((n) => !reported.has(n));
}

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
 * queue, so the queue (GitHub's `enqueuePullRequest`) is the only way in. `required`: the check names the base's rules require
 * (branch protection and rulesets); absent when they could not be read, which gates like none. `parent`: for a PR on another
 * branch, the PR whose head that branch is (a stack): still open, merged into the default branch, or neither.
 */
export type Path = { queue: boolean; required?: readonly string[]; parent?: { kind: "open" | "merged"; number: number } | { kind: "none" } };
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
  // The supply-chain exception files: where a person approves, it is a review on this head, and the source file goes alone so no
  // change records its own approval. This runs before the queue decision so no queue skips it.
  const files = pr.files;
  if (!files) return { do: "fail", why: "its changed files could not be read, so a supply-chain exception change can't be ruled out" };
  if (files.pageInfo?.hasNextPage) return { do: "fail", why: "more than 100 files changed on it, so a supply-chain exception change can't be ruled out" };
  // A rename away hides the protected path: read its source, and refuse rather than guess when that read failed.
  if (files.nodes.some((f) => f.changeType === "RENAMED") && !files.previousPaths) return { do: "fail", why: "its renamed files could not be read, so a supply-chain exception change can't be ruled out" };
  const paths = [...files.nodes.map((f) => f.path), ...(files.previousPaths ?? [])];
  const source = paths.includes(SOURCE_EXCEPTIONS);
  if (source) {
    const others = paths.filter((p) => p !== SOURCE_EXCEPTIONS);
    if (others.length) return { do: "fail", why: `a change to ${SOURCE_EXCEPTIONS} must go alone, and this also changes ${others.join(", ")}` };
  }
  const approved = (pr.latestOpinionatedReviews?.nodes ?? []).some((r) => r.state === "APPROVED" && r.commit?.oid === pr.headRefOid && person(r));
  const personFor = (what: string): Decision => ({ do: "wait", why: `${what} needs a person's approving review on its head`, approval: true, appApprove: false });
  // The entries the PR adds or changes there; absent when the file is unchanged, undefined text when it could not be read.
  const added = paths.includes(EXCEPTIONS) ? (files.exceptions ? addedLines(files.exceptions) : null) : [];
  if (!approved) {
    if (source) return personFor(`a change to ${SOURCE_EXCEPTIONS}`);
    if (added === null) return personFor(`a change to ${EXCEPTIONS} that could not be read`);
    if (!added.every(namesAdvisory)) return personFor(`a change to ${EXCEPTIONS} that adds an entry without a security advisory`);
  }
  const rollup = rollupOf(pr);
  if (rollup?.contexts.pageInfo?.hasNextPage) return { do: "fail", why: "more than 100 checks on its head, so not all of them can be read" };
  // The observe twin of the approval check never gates (neutral, or in progress while the module judges); the required one gates when it failed.
  const all = contextChecks(rollup).filter((c) => !(c.name === REVIEW_STATUS && c.kind === "status") && c.name !== APPROVAL_OBSERVE);
  const missing = missingOf(rollup, path.required);
  const named = latestChecks(judgedRuns(gating(all, path.required)));
  // Check names are set by whoever can push to the repo: counted, never quoted.
  const red = named.filter((c) => !c.ok && !c.pending);
  if (red.length) return { do: "fail", why: `${red.length} check(s) failed on its head` };
  if (missing.length) return { do: "wait", why: `${missing.length} required check(s) have not reported on its head yet` };
  // A pending approval check is GitHub's required-check rule's to hold and approval-carry's verdict's (Ship asks it): a module turned off mid-judge never finishes it.
  if (named.some((c) => c.pending && c.name !== APPROVAL_CHECK)) return { do: "wait", why: "checks are still running on its head" };
  if (review !== "unchecked" && review.verdict === "wait") return { do: "wait", why: `code review: ${review.reasons.join("; ").replace(/`/g, "'").slice(0, 400) || "its verdict on this head is not in yet"}` };
  // An advisory entry rests on code review: the file at the head it last reviewed must have held it, else a person looks instead.
  if (!approved && added?.length && review !== "unchecked" && review.verdict === "pass") {
    const reviewed = review.reviewedHead === head ? files.exceptions?.head : files.exceptions?.reviewed;
    const unseen = addedLines({ base: reviewed ?? "", head: files.exceptions?.head ?? "" });
    if (added.some((l) => unseen.includes(l))) return personFor(`a change to ${EXCEPTIONS} that code review did not review`);
  }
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
          return { do: "wait", why: "a code owner's approving review is requested on its head, and GitHub has not worked out its merge state yet", approval: true, appApprove: false, settling: true };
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

/** A PR head's checks by name as the merge rule judges them (each name's newest run that judged the head), as pr_state shows them; `required: false` marks an informational one (the base branch does not require it), which no merge waits on. `key` names the entry across a check run and a status context of the same name, so a page cursor resumes after exactly the entry it names. A required check not yet reported on the head is shown `EXPECTED` (GitHub's word for it): `decide` waits on it, so a reader of `checks` must see a check still to finish, never a green head. */
type NamedCheck = { key: string; name: string; status: string | null; required?: false };
export function checksOf(pr: Pr, required?: readonly string[]): NamedCheck[] {
  const all = contextChecks(rollupOf(pr)).filter((c) => !(c.name === REVIEW_STATUS && c.kind === "status"));
  const gates = new Set(gating(all, required));
  const named: NamedCheck[] = latestChecks(judgedRuns(all)).map((c) => ({ key: `${c.kind}:${c.name}`, name: c.name, status: c.status ?? null, ...(gates.has(c) ? {} : { required: false as const }) }));
  return [...named, ...missingOf(rollupOf(pr), required).map((name) => ({ key: `missing:${name}`, name, status: "EXPECTED" }))];
}

/** What a reader that judges CI (Ship) needs of a head's checks, over the whole list (never a page): the checks that gate, the
 *  approval check apart, `red` when one failed (`failing`, by name), `pending` while one runs or a required one has not reported,
 *  else `green`; `complete` is false when the rollup was cut. The approval check approval-carry posts is judged on its own: its
 *  newest run passed, failed or is pending, or it is `absent` (approval-carry is off here). */
type CheckSummary = { state: "red" | "pending" | "green"; failing: string[]; complete: boolean; missing: string[]; running: boolean };
export function checkSummary(pr: Pr, required?: readonly string[]): { check_summary: CheckSummary; approval_check: "pass" | "fail" | "pending" | "absent" } {
  const rollup = rollupOf(pr);
  const all = contextChecks(rollup).filter((c) => !(c.name === REVIEW_STATUS && c.kind === "status") && c.name !== APPROVAL_OBSERVE);
  const red = (c: Check) => !c.ok && !c.pending;
  const ci = latestChecks(judgedRuns(gating(all, required))).filter((c) => c.name !== APPROVAL_CHECK);
  // At most 20 names: a reply's budget, and a reader acts on which kinds fail, never on a long list.
  const failing = [...new Set(ci.filter(red).map((c) => c.name))].slice(0, 20);
  const missing = missingOf(rollup, required);
  const pending = missing.some((n) => n !== APPROVAL_CHECK) || ci.some((c) => c.pending);
  const approval = latestChecks(judgedRuns(all.filter((c) => c.name === APPROVAL_CHECK)));
  // `missing`: required names with no run on the head. `running`: any check still going, gating or not (a non-gating job may post a required aggregate).
  const running = latestChecks(judgedRuns(all.filter((c) => c.name !== APPROVAL_CHECK))).some((c) => c.pending);
  return {
    check_summary: { state: failing.length ? "red" : pending ? "pending" : "green", failing, complete: rollup?.contexts.pageInfo?.hasNextPage !== true, missing: missing.filter((n) => n !== APPROVAL_CHECK), running },
    // A required approval check not posted yet is approval-carry's still to judge, never CI's.
    approval_check: missing.includes(APPROVAL_CHECK) ? "pending" : !approval.length ? "absent" : approval.some(red) ? "fail" : approval.some((c) => c.pending) ? "pending" : "pass",
  };
}
