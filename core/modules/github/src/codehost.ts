import { createHash } from "node:crypto";
import { RepoInput, z, type HostApi, REPO_NAME } from "@aidenhq/core-sdk";
import { AUTHORITIES, closedIssues, DECISION_LABEL } from "@aidenhq/core-sdk/official";
import { branchArg, errorDetail, HttpError, Refused, request, SHA, splitRepo, UNTRUSTED, writtenBy, type GitHub } from "./client.ts";
import { parse } from "./json.ts";
import { checkSummary, checksOf, decide, EXCEPTIONS, HOLD_LABEL, isHold, MergeState, UNCHECKED, type Path, type Review, type Rollup } from "./merge-rule.ts";
import { openMemberComments } from "./member-comments.ts";
import { reviewCommentId, threads } from "./reads.ts";
import { MUTATIONS } from "./writes.ts";
import { proveProductIssue, publicTerms, recordProductSuccessor, signedClean } from "./product.ts";
import { publicText } from "./scrub.ts";
import { RateLimitedRead } from "./rate.ts";
import { sweepable, sweepView } from "./sweep.ts";
import { read, write, type Ctx, type Read, type Write } from "./tool.ts";

// The code host's pull request writes on the github connection: the PR, merge, close
// and branch kinds. Each is a plan the kernel checks against the manifest's `verify` and sends with the connection's
// credential. A PR opens only from a branch the task may publish (the kernel's `codehost.publish_check`), and records its
// task, so a later push onto it is verified (`codehost:facts`). A merge is decided by the merge rule (merge-rule.ts) at
// intent and bound to that head; its commit message carries this write's own mark, the one thing that proves a lost
// answer delivered (`status`).

// The file paths one repo_head page carries (bytes), so a reply stays near the ~8k characters an agent is handed; the tree last read is kept briefly so the next page costs no request.
const PATH_PAGE_BYTES = 7_000;
/** A page of `pr_state`'s checks by name: a head with hundreds of distinct names stays within the agent-facing reply budget. */
const CHECK_PAGE_BYTES = 7_000;
const TREE_KEEP_MS = 60_000;
let treeRead: { key: string; at: number; paths: string[]; truncated: boolean } | undefined;
const MARK = /^Merge-Mark: [0-9a-f-]{36}$/;
const repoArg = RepoInput.describe("owner/repo, or the repository's GitHub address");
// A repository exactly as GitHub names it (no trailing slash or extra segment): what a creation or setting change is checked and sent for.
const plainRepo = RepoInput.describe("owner/repo, or the repository's GitHub address");
const number = z.number().int().min(1).max(9_999_999_999);

const Ok = z.object({ ok: z.literal(true) });
// What code review says beside its verdict: its important findings still open and the head's risk tier, when it knows them.
const Facts = { open_important: z.number().int().min(0).optional(), tier: z.string().optional(), reviewed_head: z.string().optional() };
const Verdict = z.union([z.object({ none: z.literal(true) }), z.object({ verdict: z.literal("pass"), ...Facts }), z.object({ verdict: z.literal("wait"), reasons: z.array(z.object({ text: z.string() })), ...Facts })]);
type ReviewView = { review: Review; findings: number | null; tier: string | null };

/** The App's own recorded approvals (`app_approvals`): one made on an earlier commit may still count for GitHub's rules, and one on this head is the App's. */
async function appApprovals(ctx: HostApi, repo: string, number: number, head: string): Promise<{ stale: boolean; here: boolean }> {
  const { rows } = await ctx.db.query("select bool_or(head <> $3) as stale, bool_or(head = $3) as here from app_approvals where repo = $1 and number = $2", [repo.toLowerCase(), number, head]);
  return { stale: rows[0]?.stale === true, here: rows[0]?.here === true };
}
/** Whether one of the App's recorded approvals of this head is still an approval on GitHub; the records of those that are not are forgotten. */
async function stillApproved(gh: GitHub, owner: string, name: string, number: number, head: string, ctx: HostApi): Promise<boolean> {
  const { rows } = await ctx.db.query("select review_id::text as id from app_approvals where repo = $1 and number = $2 and head = $3", [`${owner}/${name}`.toLowerCase(), number, head]);
  let held = false;
  for (const r of rows) {
    const got = await gh.raw(`/repos/${owner}/${name}/pulls/${number}/reviews/${r.id}`);
    // A lookup that failed any other way is no answer: the state read fails rather than say the approval is gone.
    if (got.status >= 300 && got.status !== 404) throw new HttpError(got.status, `GitHub ${got.status} for GET review ${r.id} of ${owner}/${name}#${number}: ${errorDetail(parse(got.body))}`, got.app !== undefined);
    if (got.status < 300 && z.looseObject({ state: z.string() }).safeParse(parse(got.body)).data?.state === "APPROVED") held = true;
    else await ctx.db.query("delete from app_approvals where repo = $1 and number = $2 and review_id = $3", [`${owner}/${name}`.toLowerCase(), number, r.id]);
  }
  return held;
}
const STALE_APPROVAL = "the App's approval of an earlier commit may still count: Ship dismisses it first";

/** Code review's verdict on the head, through the kernel; an answer out of shape refuses rather than passes. */
export async function reviewOf(ctx: HostApi, repo: string, number: number, head: string): Promise<ReviewView> {
  const v = Verdict.safeParse(await ctx.host("codehost.review_gate", { repo, number, head }));
  if (!v.success) throw new Refused(`code review's verdict on ${repo}#${number} could not be read: nothing was merged`);
  // No code review module answers (turned off, or failed to load): no verdict, so nothing merges.
  if ("none" in v.data) return { review: { verdict: "wait", reasons: ["no code review module is on to give its verdict, and merging needs one"] }, findings: null, tier: null };
  const facts = { findings: v.data.open_important ?? null, tier: v.data.tier ?? null };
  return v.data.verdict === "pass" ? { review: { verdict: "pass", reviewedHead: v.data.reviewed_head }, ...facts } : { review: { verdict: "wait", reasons: v.data.reasons.map((r) => r.text) }, ...facts };
}
const HostRefusal = z.object({ kind: z.literal("refused"), why: z.string() });

/** Whether the call's own task is a fix task Ship filed on this PR's adoption (the kernel asks the modules that track adoptions). */
async function filedFix(gh: GitHub, ctx: HostApi, owner: string, name: string, number: number): Promise<boolean> {
  // A PR that can't be read has no fix task: the caller refuses as for any task that did not open it.
  const pr = z.looseObject({ head: z.looseObject({ ref: z.string() }) }).safeParse(await gh.get(`/repos/${owner}/${name}/pulls/${number}`).catch(() => undefined));
  if (!pr.success) return false;
  return z.object({ filed: z.boolean() }).parse(await ctx.host("codehost.filed_on", { repo: `${owner}/${name}`, number, branch: pr.data.head.ref })).filed;
}

/** The kernel's verdict on the call's own task changing `repo` (opening a PR from `branch`, when given): refused with its words, or nothing. */
export async function publishable(ctx: HostApi, repo: string, branch?: string): Promise<void> {
  const r = await ctx.host("codehost.publish_check", { repo, ...(branch === undefined ? {} : { branch }) });
  const no = HostRefusal.safeParse(r);
  if (no.success) throw new Refused(no.data.why);
  if (!Ok.safeParse(r).success) throw new Refused(`the publish check for ${repo} gave no answer: nothing was sent`);
}

/** One mark per task and PR head: a replayed step gets the same arguments back, and no other actor's merge carries it. */
function markOf(task: string, repo: string, number: number, head: string): string {
  const h = createHash("sha256").update(`${task}:${repo.toLowerCase()}#${number}@${head}`).digest("hex");
  return `Merge-Mark: ${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// An open's mark: plain hex, which the product repo's scrub passes (a uuid shape is owner data there).
function openMark(task: string, repo: string, a: { head: string; base: string; title: string }): string {
  return `Open-Mark: ${createHash("sha256").update(JSON.stringify([task, repo.toLowerCase(), a.head, a.base, a.title])).digest("hex").slice(0, 32)}`;
}
const OPEN_MARK = /<!-- (Open-Mark: [0-9a-f]{32}) -->/g;

const PrFile = z.array(z.looseObject({ filename: z.string(), status: z.string(), previous_filename: z.string().optional() }));
type PrState = NonNullable<NonNullable<MergeState["repository"]>["pullRequest"]>;
// GitHub lists at most 3,000 of a PR's files over REST; a longer list stays cut.
const FILE_PAGES = 30;
// GitHub's compare lists at most 300 files without paging: at the cap a missing rename is unknown, never empty.
const COMPARE_FILES = 300;
const REVIEW_PAGES = 50;
const CHECK_PAGES = 20;

/** A head's check contexts read to their end (or `CHECK_PAGES` more pages): a re-run adds a context per attempt, so the newest
 *  run of a name may sit past the first hundred. A rollup left with `hasNextPage` is what the merge rule refuses on, so a later
 *  page GitHub will not answer leaves the rollup cut instead of failing the whole read. */
async function allContexts(gh: GitHub, at: { owner: string; name: string; number: number; oid?: string | null | undefined }, rollup: NonNullable<Rollup>): Promise<NonNullable<Rollup>> {
  let contexts = rollup.contexts;
  for (let page = 0; page < CHECK_PAGES && contexts.pageInfo?.hasNextPage; page++) {
    const after = contexts.pageInfo?.endCursor;
    if (!after) break;
    let commit: { oid?: string | null | undefined; statusCheckRollup?: Rollup } | null | undefined;
    try {
      commit = MergeState.parse(await gh.graphql("head_checks", { owner: at.owner, name: at.name, number: at.number, headAfter: after })).repository?.pullRequest?.commits?.nodes[0]?.commit;
    } catch {
      // A page refused, rate-limited or malformed: the rollup stays cut and `decide` refuses it, rather than the read failing.
      break;
    }
    // The head moved between pages: mixing its checks in would judge one commit by another's. A cut rollup makes the rule refuse.
    if (!commit?.statusCheckRollup || (at.oid && commit.oid !== at.oid)) break;
    contexts = { pageInfo: commit.statusCheckRollup.contexts.pageInfo ?? { hasNextPage: false }, nodes: [...contexts.nodes, ...commit.statusCheckRollup.contexts.nodes] };
  }
  return { ...rollup, contexts };
}

/** A PR's changed files over REST, read to their end (GitHub lists at most 3,000: `cut` says the list went on past them). */
async function prFiles(gh: GitHub, at: { owner: string; name: string; number: number }, stopAt?: (f: z.infer<typeof PrFile>[number]) => boolean): Promise<{ files: z.infer<typeof PrFile>; cut: boolean }> {
  const files: z.infer<typeof PrFile> = [];
  for (let page = 1; page <= FILE_PAGES; page++) {
    const got = PrFile.parse(await gh.get(`/repos/${at.owner}/${at.name}/pulls/${at.number}/files`, { per_page: 100, page }));
    files.push(...got);
    if (got.some((f) => stopAt?.(f)) || got.length < 100) return { files, cut: false };
  }
  return { files, cut: true };
}

/** The changed paths the merge rule judges. GraphQL lists a PR's first hundred files and names only a rename's destination, so a
 *  PR with a rename or more than a hundred files reads its list over REST: every path (a protected file may sit on any page), and a
 *  rename's source from `previous_filename`. A read that fails (or a list past GitHub's 3,000) leaves the list cut or
 *  `previousPaths` unset, which the merge rule refuses rather than reading as no protected change. */
async function changedPaths(gh: GitHub, at: { owner: string; name: string; number: number }, files: NonNullable<PrState["files"]>): Promise<void> {
  const cut = files.pageInfo?.hasNextPage === true;
  if (!cut && !files.nodes.some((f) => f.changeType === "RENAMED")) return;
  try {
    const all = await prFiles(gh, at);
    // A rename without its source leaves a protected path unread: refuse (the catch) rather than clear the list.
    if (all.files.some((f) => f.status === "renamed" && !f.previous_filename)) throw new Error("a renamed file has no source path");
    files.previousPaths = all.files.flatMap((f) => (f.previous_filename ? [f.previous_filename] : []));
    if (cut) {
      files.nodes = all.files.map((f) => ({ path: f.filename, changeType: f.status === "renamed" ? "RENAMED" : f.status === "removed" ? "DELETED" : f.status === "added" ? "ADDED" : null }));
      files.pageInfo = { hasNextPage: all.cut };
    }
  } catch {
    files.previousPaths = undefined;
  }
}

/** A read GitHub refuses leaves the text unread, so a person can still approve; a timeout, an outage or a rate limit is asked again. */
const unread = (err: unknown): undefined => {
  if (err instanceof HttpError && err.status < 500 && err.status !== 408) return undefined;
  throw err;
};

/** The exceptions file's text at `ref`; undefined where GitHub sends none. */
async function exceptionsAt(gh: GitHub, at: { owner: string; name: string }, ref: string): Promise<string | undefined> {
  const file = z.looseObject({ content: z.string(), encoding: z.literal("base64") }).safeParse(await gh.get(`/repos/${at.owner}/${at.name}/contents/${EXCEPTIONS}`, { ref }).catch(unread));
  return file.success ? Buffer.from(file.data.content, "base64").toString("utf8") : undefined;
}

/** The exceptions file at the PR's merge base, never the base branch's tip: an entry the base changed since is not this PR's. */
async function exceptionsBefore(gh: GitHub, at: { owner: string; name: string }, pr: NonNullable<NonNullable<MergeState["repository"]>["pullRequest"]>): Promise<string | undefined> {
  const since = z.looseObject({ merge_base_commit: z.looseObject({ sha: z.string() }) }).safeParse(await gh.get(`/repos/${at.owner}/${at.name}/compare/${encodeURIComponent(pr.baseRefName)}...${pr.headRefOid}`, { per_page: 1 }).catch(unread));
  return since.success ? exceptionsAt(gh, at, since.data.merge_base_commit.sha) : undefined;
}

/** For a PR that changes the exceptions file: its text at the merge base and at the head, for the merge rule to tell what it adds. */
async function readExceptionsChange(gh: GitHub, at: { owner: string; name: string }, pr: NonNullable<NonNullable<MergeState["repository"]>["pullRequest"]>): Promise<void> {
  const files = pr.files;
  const node = files?.nodes.find((f) => f.path === EXCEPTIONS);
  if (!files || pr.state !== "OPEN" || (!node && !files.previousPaths?.includes(EXCEPTIONS))) return;
  // Deleted or renamed away, it adds nothing.
  if (!node || node.changeType === "DELETED") {
    files.exceptions = { base: "", head: "" };
    return;
  }
  const added = node.changeType === "ADDED" || node.changeType === "RENAMED";
  const [base, head] = await Promise.all([added ? "" : exceptionsBefore(gh, at, pr), exceptionsAt(gh, at, pr.headRefOid)]);
  if (base !== undefined && head !== undefined) files.exceptions = { base, head };
}

/** `reviewOf` for a merge decision: where the PR changes the exceptions file and an older head was the last reviewed, the file as that head had it. */
async function reviewForMerge(gh: GitHub, ctx: HostApi, at: { owner: string; name: string; number: number }, state: MergeState, head: string): Promise<ReviewView> {
  const seen = await reviewOf(ctx, `${at.owner}/${at.name}`, at.number, head);
  const exceptions = state.repository?.pullRequest?.files?.exceptions;
  const older = seen.review !== "unchecked" && seen.review.verdict === "pass" && seen.review.reviewedHead !== head ? seen.review.reviewedHead : undefined;
  if (exceptions && older) exceptions.reviewed = await exceptionsAt(gh, at, older);
  return seen;
}

/** The merge state, a writer's opinions, the head's checks and the changed files paged in full. `contexts: false` skips paging
 *  the check rollup and the file list for a reader that judges neither (a hold reads state alone). */
async function mergeStateOf(gh: GitHub, at: { owner: string; name: string; number: number; contexts?: boolean }): Promise<MergeState> {
  const { owner, name, number, contexts = true } = at;
  const state = MergeState.parse(await gh.graphql("merge_state", { owner, name, number }));
  const pr = state.repository?.pullRequest;
  if (contexts && pr?.files) await changedPaths(gh, { owner, name, number }, pr.files);
  if (contexts && pr) await readExceptionsChange(gh, { owner, name }, pr);
  // A writer's latest opinion past the first hundred: the same query, from its cursor (the rest of the state is read again, and unused).
  for (let page = 0; page < REVIEW_PAGES && pr?.latestOpinionatedReviews?.pageInfo?.hasNextPage; page++) {
    const more = MergeState.parse(await gh.graphql("merge_state", { owner, name, number, after: pr.latestOpinionatedReviews.pageInfo.endCursor })).repository?.pullRequest?.latestOpinionatedReviews;
    if (!more) break;
    pr.latestOpinionatedReviews = { pageInfo: more.pageInfo ?? { hasNextPage: false }, nodes: [...pr.latestOpinionatedReviews.nodes, ...more.nodes] };
  }
  const head = pr?.commits?.nodes[0]?.commit;
  if (contexts && head?.statusCheckRollup) head.statusCheckRollup = await allContexts(gh, { owner, name, number, oid: head.oid }, head.statusCheckRollup);
  return state;
}

const BaseRules = z.looseObject({
  repository: z.looseObject({
    ref: z
      .looseObject({
        refUpdateRule: z.looseObject({ requiredStatusCheckContexts: z.array(z.string().nullable()).nullish() }).nullish(),
        rules: z.looseObject({ pageInfo: z.looseObject({ hasNextPage: z.boolean() }), nodes: z.array(z.looseObject({ type: z.string(), parameters: z.looseObject({ requiredStatusChecks: z.array(z.looseObject({ context: z.string() })).optional() }).nullish() })) }).nullish(),
      })
      .nullish(),
  }).nullish(),
});
/** The check names a branch's rules require: its branch protection (as readers see it) and every active repository and
 *  organization ruleset. Undefined when they can't all be read (an error, or more rules than a page), which gates like none. */
async function requiredChecks(gh: GitHub, owner: string, name: string, branch: string): Promise<string[] | undefined> {
  let ref: NonNullable<NonNullable<z.infer<typeof BaseRules>["repository"]>["ref"]>;
  try {
    const got = BaseRules.parse(await gh.graphql("base_rules", { owner, name, ref: `refs/heads/${branch}` })).repository?.ref;
    if (!got || got.rules?.pageInfo.hasNextPage) return undefined;
    ref = got;
  } catch {
    return undefined;
  }
  const fromRules = (ref.rules?.nodes ?? []).flatMap((r) => (r.type === "REQUIRED_STATUS_CHECKS" ? (r.parameters?.requiredStatusChecks ?? []).map((c) => c.context) : []));
  return [...new Set([...(ref.refUpdateRule?.requiredStatusCheckContexts ?? []).filter((c): c is string => !!c), ...fromRules])];
}

// The push path's rule (core/src/sandbox/push.ts): a path under .github/workflows/ may need `workflows`.
const WORKFLOW_FILE = /(^|\/)\.github\/workflows\//;
/** Whether the merge's diff changes a workflow file: GitHub refuses an App short of `workflows` on one. A list cut at
 *  GitHub's 3,000 counts as a change (a file past it may be a workflow). A list that can't be read is `undefined`: the
 *  plan asks again later rather than guess an identity from an outage. */
async function changesWorkflows(gh: GitHub, owner: string, name: string, number: number): Promise<boolean | undefined> {
  try {
    const workflow = (f: { filename: string; previous_filename?: string | undefined }) => WORKFLOW_FILE.test(f.filename) || WORKFLOW_FILE.test(f.previous_filename ?? "");
    const got = await prFiles(gh, { owner, name, number }, workflow);
    return got.cut || got.files.some(workflow);
  } catch {
    return undefined;
  }
}

type OpenThread = { id: string; comment: number; path: string; author: string; can_resolve: boolean };
/** The review threads still open: from the merge state's first hundred, or every page when more follow. */
async function openThreads(gh: GitHub, owner: string, name: string, number: number, pr: NonNullable<NonNullable<MergeState["repository"]>["pullRequest"]>): Promise<OpenThread[]> {
  if (pr.reviewThreads?.pageInfo?.hasNextPage) return (await threads({ owner, repo: name, number }, gh)).filter((t) => !t.resolved).map((t) => ({ id: t.id, comment: t.comment, path: t.path, author: t.author, can_resolve: t.canResolve }));
  return (pr.reviewThreads?.nodes ?? []).flatMap((t) => {
    const first = t.comments?.nodes[0];
    const comment = first ? reviewCommentId(first) : null;
    return t.isResolved || comment === null ? [] : [{ id: t.id, comment, path: t.path ?? "", author: first?.author?.login ?? "", can_resolve: t.viewerCanResolve !== false }];
  });
}

const BranchRef = z.looseObject({
  repository: z.looseObject({
    id: z.string().optional(),
    ref: z
      .looseObject({
        target: z.looseObject({ oid: z.string() }),
        associatedPullRequests: z.looseObject({ nodes: z.array(z.looseObject({ number: z.number(), url: z.string(), body: z.string(), baseRepository: z.looseObject({ nameWithOwner: z.string() }) })) }),
        closed: z.looseObject({ nodes: z.array(z.looseObject({ headRefOid: z.string(), baseRepository: z.looseObject({ nameWithOwner: z.string() }).nullable() })) }).optional(),
      })
      .nullable(),
  }).nullable(),
});
/** A branch's tip and its first open PR into any repository of the fork network; undefined when the branch doesn't exist. */
async function branchRef(gh: GitHub, owner: string, name: string, branch: string) {
  const d = BranchRef.parse(await gh.graphql("branch_prs", { owner, name, ref: `refs/heads/${branch}` }));
  if (!d.repository) throw new Refused(`${owner}/${name} not found`);
  return d.repository.ref ? { ...d.repository.ref, repoId: d.repository.id } : undefined;
}

const OpenPulls = z.array(z.looseObject({ number: z.number(), title: z.string().nullish(), body: z.string().nullish(), head: z.looseObject({ ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }), base: z.looseObject({ ref: z.string() }) }));
/** Open pull requests read at most (100 a page): a repo with more is read in part, which a duplicate only slips through. */
const OPEN_PAGES = 5;
/** An open PR of the repo, from a branch of the repo itself (a fork's is someone's own, never a claim) and into the same base (GitHub
 *  closes an issue only from a PR into the default branch, so a backport's `Fixes` is not a rival), that already declares it closes one of these issues. */
async function claimedBy(gh: GitHub, owner: string, name: string, issues: number[], head: string, base: string) {
  for (let page = 1; page <= OPEN_PAGES; page++) {
    const got = OpenPulls.parse(await gh.get(`/repos/${owner}/${name}/pulls`, { state: "open", per_page: 100, page }));
    for (const p of got) {
      if (p.head.ref === head || p.base.ref !== base || p.head.repo?.full_name.toLowerCase() !== `${owner}/${name}`.toLowerCase()) continue;
      const issue = closedIssues(`${p.title ?? ""}\n${p.body ?? ""}`, `${owner}/${name}`).find((n) => issues.includes(n));
      if (issue !== undefined) return { number: p.number, issue };
    }
    if (got.length < 100) break;
  }
  return undefined;
}

const Parent = z.looseObject({
  repository: z.looseObject({
    nameWithOwner: z.string(),
    ref: z.looseObject({ target: z.looseObject({ oid: z.string() }), associatedPullRequests: z.looseObject({ nodes: z.array(z.looseObject({ number: z.number(), state: z.string(), baseRefName: z.string(), headRefOid: z.string(), baseRepository: z.looseObject({ nameWithOwner: z.string() }).nullable() })) }) }).nullable(),
  }).nullable(),
});

/** How an open PR merges (merge-rule.ts `Path`): its base branch's merge queue, or, on another branch, the PR it is stacked on. */
async function pathOf(gh: GitHub, owner: string, name: string, s: MergeState): Promise<Path> {
  const pr = s.repository?.pullRequest;
  const def = s.repository?.defaultBranchRef?.name;
  if (!pr || pr.state !== "OPEN" || !def) return { queue: false };
  if (pr.baseRefName !== def) {
    const r = Parent.parse(await gh.graphql("pr_parent", { owner, name, ref: `refs/heads/${pr.baseRefName}` })).repository;
    // Only this repository's PRs from the base branch: a number elsewhere in the fork network is someone else's PR.
    const here = (r?.ref?.associatedPullRequests.nodes ?? []).filter((p) => p.baseRepository?.nameWithOwner.toLowerCase() === r?.nameWithOwner.toLowerCase());
    const open = here.find((p) => p.state === "OPEN");
    // Only a parent merged into the default branch at the base branch's tip moves the child: a branch moved or reused since
    // that merge holds work the default branch doesn't have.
    const merged = here.find((p) => p.state === "MERGED" && p.baseRefName === def && p.headRefOid === r?.ref?.target.oid);
    return { queue: false, parent: open ? { kind: "open", number: open.number } : merged ? { kind: "merged", number: merged.number } : { kind: "none" } };
  }
  return { queue: !!s.repository?.mergeQueue, ...(await requiredChecks(gh, owner, name, pr.baseRefName).then((required) => (required ? { required } : {}))) };
}

/** Whether an open PR uses `branch` as its base in this repo: deleting it would close the PRs stacked on it. (One from it,
 *  into any repository of the fork network, is `branchRef`'s.) */
async function baseInUse(gh: GitHub, owner: string, name: string, branch: string): Promise<boolean> {
  return z.array(z.unknown()).parse(await gh.get(`/repos/${owner}/${name}/pulls`, { state: "open", per_page: 1, base: branch })).length > 0;
}

const NoteRow = z.looseObject({ body: z.string().nullish(), created_at: z.string(), user: z.looseObject({ login: z.string() }).nullish(), performed_via_github_app: z.looseObject({ id: z.number() }).nullish() });
const NOTE_PAGES = 10;
/** Whether this connection posted a note opening with `<!-- marker -->` on the PR between `since` and `by`: as its App's bot or its sign-in, whichever identity this read went as. */
async function remindedBetween(gh: GitHub, owner: string, name: string, n: number, r: { marker: string; since: string; by: string }): Promise<boolean> {
  const mark = `<!-- ${r.marker} -->`;
  const [from, to] = [Date.parse(r.since), Date.parse(r.by)];
  const cache: { login?: string } = {};
  for (let page = 1; page <= NOTE_PAGES; page++) {
    const path = `/repos/${owner}/${name}/issues/${n}/comments`;
    const got = await gh.raw(path, { since: r.since, per_page: 100, page });
    if (got.status >= 300) throw new HttpError(got.status, `GitHub ${got.status} for GET ${path}: ${errorDetail(parse(got.body))}`, got.app !== undefined);
    const rows = z.array(NoteRow).parse(parse(got.body));
    for (const c of rows.filter((x) => (x.body ?? "").startsWith(mark) && Date.parse(x.created_at) >= from && Date.parse(x.created_at) <= to)) {
      if (await writtenBy(gh, c, cache)) return true;
    }
    if (rows.length < 100) return false;
  }
  return false;
}

const QuietPull = z.looseObject({ state: z.string(), user: z.looseObject({ login: z.string() }).nullish(), head: z.looseObject({ sha: z.string() }) });
const AuthorComment = z.array(z.looseObject({ user: z.looseObject({ login: z.string() }).nullish(), created_at: z.string() }));
/** Refused unless the PR is still open at `head` and its author wrote no comment after `since`. */
async function stillQuiet(gh: GitHub, owner: string, name: string, n: number, head: string, since: string): Promise<void> {
  const pr = QuietPull.parse(await gh.get(`/repos/${owner}/${name}/pulls/${n}`));
  if (pr.state !== "open") throw new Refused(`${owner}/${name}#${n} is ${pr.state}: nothing to close`);
  if (pr.head.sha !== head) throw new Refused(`${owner}/${name}#${n} has new commits since the close was decided: it stays open`);
  const author = (pr.user?.login ?? "").toLowerCase();
  const at = Date.parse(since);
  for (let page = 1; page <= 10; page++) {
    const got = AuthorComment.parse(await gh.get(`/repos/${owner}/${name}/issues/${n}/comments`, { since, per_page: 100, page }));
    if (got.some((c) => c.user?.login.toLowerCase() === author && Date.parse(c.created_at) > at)) throw new Refused(`${owner}/${name}#${n}'s author wrote since the close was decided: it stays open`);
    if (got.length < 100) break;
    if (page === 10) throw new Refused(`${owner}/${name}#${n} has too many comments to check: it stays open`);
  }
  // A reply on a review thread is the author's activity too.
  for (let page = 1; page <= 10; page++) {
    const got = AuthorComment.parse(await gh.get(`/repos/${owner}/${name}/pulls/${n}/comments`, { since, per_page: 100, page }));
    if (got.some((c) => c.user?.login.toLowerCase() === author && Date.parse(c.created_at) > at)) throw new Refused(`${owner}/${name}#${n}'s author replied on a review thread since the close was decided: it stays open`);
    if (got.length < 100) return;
  }
  throw new Refused(`${owner}/${name}#${n} has too many review comments to check: it stays open`);
}

async function defaultBranch(gh: GitHub, owner: string, name: string): Promise<string> {
  return (await gh.get<{ default_branch: string }>(`/repos/${owner}/${name}`)).default_branch;
}

/** The product repo's public text (a PR's title and description) is scrubbed of owner data, as issues and comments there are. */
async function cleanText<T extends { title?: string | undefined; body?: string | undefined }>(ctx: HostApi, repo: string, a: T): Promise<T> {
  const p = await publicTerms(ctx);
  if (p.repo !== repo.toLowerCase()) return a;
  return { ...a, ...(a.title === undefined ? {} : { title: publicText(a.title, p.terms, "pull request title") }), ...(a.body === undefined ? {} : { body: publicText(a.body, p.terms, "pull request") }) };
}
async function checkText(ctx: HostApi, repo: string, a: { title?: string | undefined; body?: string | undefined }): Promise<void> {
  const p = await publicTerms(ctx);
  if (p.repo !== repo.toLowerCase()) return;
  if (a.body !== undefined) signedClean(a.body, p.terms, "pull request");
  if (a.title !== undefined && publicText(a.title, p.terms, "pull request title") !== a.title) throw new Refused("the pull request title carries owner data: it was not sent");
}

const openInput = z.object({
  repo: repoArg,
  head: branchArg.describe("The branch the PR publishes, in the same repository: agent/<task number>/<topic>"),
  base: branchArg.optional().describe("The branch it merges into; the repository's default branch when left out"),
  title: z.string().min(1).max(256),
  // Under GitHub's 65,536 with room for the open's mark and the signature, which the plan's parse counts.
  body: z.string().min(1).max(65_000),
  draft: z.boolean().optional(),
});
const updateInput = z.object({
  repo: repoArg,
  number,
  title: z.string().min(1).max(256).optional(),
  body: z.string().min(1).max(60_000).optional().describe("The PR's whole new description: it replaces the old one"),
  base: branchArg.optional(),
  if_title: z.string().max(1024).optional().describe("The title the change was decided on: nothing is sent once the PR's title differs"),
});
/** A calling module's own stop label (Ship's per-repo `stop_label`): it holds the PR besides `ship:stop`, never instead of it. */
const stopLabelArg = z.string().min(1).max(50).optional().describe("The calling module's own stop label: it holds the PR too, besides `ship:stop`");
const mergeInput = z.object({
  repo: repoArg,
  number,
  head: z.string().regex(SHA).describe("The head commit the merge is for (40 hex): it merges only while the PR is still at it"),
  method: z.enum(["squash", "merge", "rebase"]).optional().describe("Set by the code host from what the repository allows"),
  mark: z.string().regex(MARK).optional().describe("Set by the code host"),
  pr_id: z.string().min(1).max(100).optional().describe("Set by the code host when the branch's merge queue is the way in"),
  ask: z.string().min(1).max(100).optional().describe("A module's own name for this ask (its event position): its merge's mark is its own"),
  stack: z.literal("merge_queue").optional().describe("Ask again after GitHub refused the queue entry because the PR is part of a stack: it goes in through GitHub's async merge API, as the owner's sign-in"),
  stop_label: stopLabelArg,
});
const closeInput = z.object({
  repo: repoArg,
  number,
  head: z.string().regex(SHA).optional().describe("The head the close was decided at: nothing is closed once the PR moved past it (a module's own close names it)"),
  quiet_since: z.string().datetime({ offset: true }).optional().describe("The author's last activity the close was decided on: nothing is closed once they commented since (a module's own close names it)"),
  reminded: z
    .object({ marker: z.string().regex(/^aidenhq-[a-z][a-z-]{0,40}$/), by: z.string().datetime({ offset: true }) })
    .optional()
    .describe("The reminder the close follows: this connection's own note opening with the marker, posted after `quiet_since` and at or before `by` (a module's own close names it)"),
});
const holdInput = z.object({
  repo: repoArg,
  number,
  hold: z.boolean().optional().describe("true (the default) holds the PR; false lifts a hold this tool put on it"),
  label: z.enum(["add", "keep", "remove"]).optional().describe("Set by the code host"),
  pr_id: z.string().min(1).max(100).optional().describe("Set by the code host when the PR is in the merge queue and leaves it"),
});
const retargetInput = z.object({ repo: repoArg, number, base: branchArg.optional().describe("Set by the code host: the repository's default branch") });
const commentsArg = z.object({
  since: z.string().datetime({ offset: true }).describe("Count conversation comments written after this time (when the PR was handed over)"),
  author: z.string().max(100).optional().describe("A login whose own conversation comments are not counted (the PR's author)"),
  ignore: z.array(z.string().max(100)).max(50).optional().describe("Logins whose comments neither ask nor answer"),
});
const branchInput = z.object({
  repo: repoArg,
  branch: branchArg,
  tip: z.string().regex(SHA).optional().describe("The commit the branch must still be at (branch_sweep's `tip`): it is deleted only from there"),
  pr: number.optional().describe("The closed or merged pull request the sweep matched: its head at `tip` is checked by number instead of a capped association list"),
  ref: z.string().optional().describe("Set by the code host"),
  repo_id: z.string().optional().describe("Set by the code host"),
});
// The compare-and-delete: GitHub deletes the ref only while it is still at `beforeOid`.
// One ref, from scalar variables: the request can name no other ref than the one checked.
const UPDATE_REFS = 'mutation($repo: ID!, $ref: GitRefname!, $before: GitObjectID!) { updateRefs(input: { repositoryId: $repo, refUpdates: [{ name: $ref, beforeOid: $before, afterOid: "0000000000000000000000000000000000000000" }] }) { clientMutationId } }';

// Entering the merge queue at one head: GitHub refuses it once the PR moved past `expectedHeadOid`.
const ENQUEUE = "mutation($pr: ID!, $head: GitObjectID!) { enqueuePullRequest(input: { pullRequestId: $pr, expectedHeadOid: $head }) { mergeQueueEntry { id } } }";

// Taking a pull request out of its merge queue: the label alone doesn't stop a queued merge.
const DEQUEUE = "mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { state } } }";

const SWEEP_BYTES = 8_000;

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(\[bot\])?$/;
const Permission = z.looseObject({ permission: z.string(), role_name: z.string().optional() });

const RUN = /<!-- aidenhq-review-run: ([\w-]{1,80}) -->/;
const FINDING = /<!-- aidenhq-finding: ([\w-]{1,80}) -->/;
const MAX_PAGES = 30;

const Posted = z.looseObject({ id: z.number().nullish(), user: z.looseObject({ login: z.string().nullish() }).nullish(), body: z.string().nullish(), commit_id: z.string().nullish(), in_reply_to_id: z.number().nullish() });
type Posted = z.infer<typeof Posted>;

/** Every item of a REST list (100 a page); more than MAX_PAGES pages throws, so a caller never takes a partial list for the whole. */
async function allPages(gh: GitHub, path: string): Promise<Posted[]> {
  const all: Posted[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const got = z.array(Posted).parse(await gh.get(path, { per_page: 100, page }));
    all.push(...got);
    if (got.length < 100) return all;
  }
  throw new Error(`${path} has more than ${MAX_PAGES} pages; not read in part`);
}

export const codehostReads: Record<string, Read> = {
  repo_permission: read(
    "What one GitHub login may do in a repository: `permission` (admin, write, read or none) and `member` (true for write access or more), from the repository's own collaborator record.",
    z.object({ repo: repoArg, login: z.string().regex(LOGIN) }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      try {
        const p = Permission.parse(await gh.get(`/repos/${owner}/${name}/collaborators/${encodeURIComponent(a.login)}/permission`));
        return { permission: p.permission, role: p.role_name ?? null, member: p.permission === "admin" || p.permission === "write" };
      } catch (err) {
        // GitHub answers a login that is no collaborator with 404: no access, not an error.
        if (err instanceof HttpError && err.status === 404) return { permission: "none", role: null, member: false };
        throw err;
      }
    },
  ),
  repo_head: read(
    "A repository's default branch and its head commit now (or the commit `ref` names, a full sha), with the file paths at that commit about 7 KB at a time: ask again with `ref` = the sha and `from` = `next_from` for the rest. `truncated` says GitHub cut the tree. Reads any repository the sign-in can read.",
    z.object({ repo: repoArg, ref: z.string().regex(SHA).optional(), from: z.number().int().min(0).optional() }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const from0 = a.from ?? 0;
      // A later page of a pinned commit asks GitHub for nothing it was told already: the commit is `ref`, the tree is the one just read.
      const branch = from0 > 0 && a.ref ? "" : z.looseObject({ default_branch: z.string() }).parse(await gh.get(`/repos/${owner}/${name}`)).default_branch;
      const sha = a.ref ?? z.looseObject({ sha: z.string().regex(SHA) }).parse(await gh.get(`/repos/${owner}/${name}/commits/${encodeURIComponent(branch)}`)).sha;
      const key = `${owner}/${name}@${sha}`.toLowerCase();
      if (!treeRead || treeRead.key !== key || Date.now() - treeRead.at > TREE_KEEP_MS) {
        const Tree = z.looseObject({ tree: z.array(z.looseObject({ path: z.string(), type: z.string() })).optional(), truncated: z.boolean().optional() });
        // A tree past the HTTP limit (and only that: any other failure is the caller's) is read one level only: the top-level paths, said truncated.
        const whole = await gh.get(`/repos/${owner}/${name}/git/trees/${sha}`, { recursive: 1 }).then((r) => Tree.parse(r), async (err: unknown) => { if (!/response is over \d+ bytes/.test(err instanceof Error ? err.message : "")) throw err; return { ...Tree.parse(await gh.get(`/repos/${owner}/${name}/git/trees/${sha}`)), truncated: true }; });
        treeRead = { key, at: Date.now(), paths: (whole.tree ?? []).filter((e) => e.type === "blob").map((e) => e.path), truncated: whole.truncated === true };
      }
      const { paths: all, truncated } = treeRead;
      const from = Math.min(from0, all.length);
      let end = from, bytes = 0;
      // A page stays within the agent-facing reply budget: at least one path, then up to PATH_PAGE_BYTES of them.
      for (; end < all.length; end++) {
        const n = Buffer.byteLength(all[end] ?? "") + 4;
        if (end > from && bytes + n > PATH_PAGE_BYTES) break;
        bytes += n;
      }
      return { repo: `${owner}/${name}`, branch, sha, truncated, paths: all.slice(from, end), ...(end < all.length ? { next_from: end } : {}) };
    },
  ),
  branch_sweep: read(
    "The branches of a repository the sweep may delete, a page at a time by name (ask again with `after: next` for the rest): each a closed or merged pull request's head branch still at that PR's head, in this repository, not the default branch, used by no open pull request, in a repository that deletes head branches on merge. Delete each with branch_delete at its `tip`.",
    z.object({ repo: repoArg, after: z.string().max(255).optional().describe("The `next` of the previous page") }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const all = sweepable(await sweepView(gh, owner, name))
        .filter((b) => a.after === undefined || b.branch > a.after)
        .sort((x, y) => (x.branch < y.branch ? -1 : x.branch > y.branch ? 1 : 0));
      // As many as fit the reply budget, so the cursor is never cut off.
      const page: typeof all = [];
      let size = 0;
      for (const b of all) {
        size += JSON.stringify(b).length + 1;
        if (size > SWEEP_BYTES) break;
        page.push(b);
      }
      return { branches: page, ...(page.length < all.length ? { next: page.at(-1)?.branch } : {}) };
    },
  ),
  pr_facts: read(
    "A pull request by number, over a REST read the App can serve: its state, head commit, base branch and commit, whether it is a draft or from a fork, its author's login, whether it merged, how many files it changes (`changed_files`) and, for a merged PR, the first parent of its merge commit (the base it merged onto).",
    z.object({ repo: repoArg, number }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const pr = z.looseObject({
        state: z.string(), merged: z.boolean().optional(), commits: z.number().optional(), merge_commit_sha: z.string().nullable().optional(), draft: z.boolean().optional(), changed_files: z.number().optional(),
        user: z.looseObject({ login: z.string() }).nullable().optional(),
        head: z.looseObject({ sha: z.string(), repo: z.looseObject({ full_name: z.string() }).nullable().optional() }), base: z.looseObject({ ref: z.string(), sha: z.string().optional() }),
      }).parse(await gh.get(`/repos/${owner}/${name}/pulls/${a.number}`));
      if (!SHA.test(pr.head.sha)) throw new Refused(`${owner}/${name}#${a.number}'s head commit can't be read`);
      // As github_issue_read reads it: a fast-forward's only parent is a PR commit, so its base is not the merge parent.
      const merge = pr.merged === true && pr.merge_commit_sha && (pr.merge_commit_sha !== pr.head.sha || pr.commits === 1) ? pr.merge_commit_sha : undefined;
      const parents = merge ? z.looseObject({ parents: z.array(z.looseObject({ sha: z.string() })).optional() }).parse(await gh.get(`/repos/${owner}/${name}/commits/${merge}`)).parents : undefined;
      const parent = parents?.[0]?.sha;
      // As the feed reads a PR: a head in another repository (or one deleted) is a fork's, and a deleted account is "ghost".
      return {
        state: pr.state.toUpperCase(), head: pr.head.sha, base_ref: pr.base.ref, base: pr.base.sha && SHA.test(pr.base.sha) ? pr.base.sha : null, draft: pr.draft === true,
        fork: (pr.head.repo?.full_name ?? "").toLowerCase() !== `${owner}/${name}`.toLowerCase(), author: pr.user?.login || "ghost", merged: pr.merged === true, merge_parent: parent && SHA.test(parent) ? parent : null,
        ...(pr.changed_files === undefined ? {} : { changed_files: pr.changed_files }),
      };
    },
  ),
  pr_review_runs: read(
    "Which of code review's posts landed on a pull request, by evidence: `reviews` (each review of this install's own identities that carries a review-run marker: `run` and the `commit` it was left on) and `comments` (each line or file comment of theirs carrying a run and a finding marker: `run`, `finding`, and `comment`, the id of the thread it starts). Anyone else's review or comment is ignored, marker or not. Every page is read; a pull request with more than 30 pages of either fails the read rather than answer partly.",
    z.object({ repo: repoArg, number }),
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const ours = new Set<string>();
      const app = z.object({ login: z.string() }).nullable().parse(await ctx.host("app.identity", {}));
      if (app) ours.add(app.login.toLowerCase());
      // An App installation token has no user: GitHub answers 403 "Resource not accessible by integration", the one answer
      // that means "no sign-in login", and the read goes on with the App's own. Any other failure (a 5xx, a 401, a timeout)
      // leaves the marker read unsettled: an absent-looking answer would make reconciliation send a posted review again.
      try {
        ours.add((await gh.get<{ login: string }>("/user")).login.toLowerCase());
      } catch (err) {
        if (err instanceof RateLimitedRead) throw err;
        if (!(err instanceof HttpError && err.status === 403 && /resource not accessible by integration/i.test(err.message))) throw err;
      }
      const mine = (u: Posted["user"]) => typeof u?.login === "string" && ours.has(u.login.toLowerCase());
      const base = `/repos/${owner}/${name}/pulls/${a.number}`;
      const reviews = (await allPages(gh, `${base}/reviews`)).flatMap((r) => {
        const run = mine(r.user) ? RUN.exec(r.body ?? "")?.[1] : undefined;
        return run && r.commit_id ? [{ run, commit: r.commit_id }] : [];
      });
      const comments = (await allPages(gh, `${base}/comments`)).flatMap((c) => {
        const run = mine(c.user) ? RUN.exec(c.body ?? "")?.[1] : undefined;
        const finding = run ? FINDING.exec(c.body ?? "")?.[1] : undefined;
        // `comment`: the id of the thread it starts, which a reply or a resolve names.
        return run && finding ? [{ run, finding, ...(typeof c.id === "number" && c.in_reply_to_id == null ? { comment: c.id } : {}) }] : [];
      });
      return { reviews, comments };
    },
  ),
  pr_changes: read(
    "A pull request's net change against its base, file by file (path and status: added, removed, modified, renamed, with `previous_filename` when renamed), with its base branch's tip, its head commit and the merge-base of the two; `since_base` (an earlier commit) adds `base_changed`: the paths the base branch itself changed since then, `base_removed`: the paths it removed or moved away, `base_cut` when that comparison reached GitHub's 300-file cap, and `base_unverified` when the base branch no longer descends from that commit; `since_head` (an earlier head) adds `head_renamed`: the files renamed between that head and the current one, or null when GitHub cannot compare them directly. `cut` when a file list ran out.",
    z.object({ repo: repoArg, number, since_base: z.string().regex(/^[0-9a-f]{40}$/).optional(), since_head: z.string().regex(/^[0-9a-f]{40}$/).optional() }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const at = `/repos/${owner}/${name}`;
      const Pr = z.looseObject({ base: z.looseObject({ ref: z.string() }), head: z.looseObject({ sha: z.string() }) });
      const Compare = z.looseObject({ merge_base_commit: z.looseObject({ sha: z.string() }).optional(), files: PrFile.default([]) });
      // A head that moved between reads would make the file list, merge-base and head describe different snapshots: read again once.
      for (let attempt = 0; attempt < 2; attempt++) {
        const pr = Pr.parse(await gh.get(`${at}/pulls/${a.number}`));
        const head = pr.head.sha;
        if (!SHA.test(head)) throw new Refused(`${owner}/${name}#${a.number}'s head commit can't be read`);
        const base = z.looseObject({ sha: z.string() }).parse(await gh.get(`${at}/commits/${encodeURIComponent(pr.base.ref)}`)).sha;
        const mb = Compare.parse(await gh.get(`${at}/compare/${base}...${head}`, { per_page: 1 }));
        const mergeBase = mb.merge_base_commit?.sha;
        if (!mergeBase || !SHA.test(mergeBase)) throw new Refused(`${owner}/${name}#${a.number}'s merge-base with ${pr.base.ref} can't be read`);
        const files: { path: string; status: string; previous_filename?: string }[] = [];
        let page = 1;
        for (; page <= FILE_PAGES; page++) {
          const got = PrFile.parse(await gh.get(`${at}/pulls/${a.number}/files`, { per_page: 100, page }));
          files.push(...got.map((f) => ({ path: f.filename, status: f.status, ...(f.previous_filename ? { previous_filename: f.previous_filename } : {}) })));
          if (got.length < 100) break;
        }
        let cut = page > FILE_PAGES;
        let baseChanged: string[] | undefined;
        let baseRemoved: string[] | undefined;
        let baseCut = false;
        let baseUnverified = false;
        if (a.since_base !== undefined) {
          if (a.since_base === base) {
            baseChanged = [];
            baseRemoved = [];
          } else {
            try {
              const c = Compare.parse(await gh.get(`${at}/compare/${a.since_base}...${base}`, { per_page: 100 }));
              // Compare is merge-base relative: a base force-pushed or retargeted since is no changes-since comparison.
              if (c.merge_base_commit?.sha !== a.since_base) {
                baseUnverified = true;
                baseChanged = [];
                baseRemoved = [];
              } else {
                baseChanged = c.files.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]);
                baseRemoved = c.files.flatMap((f) => (f.status === "removed" ? [f.filename] : f.status === "renamed" && f.previous_filename ? [f.previous_filename] : []));
                baseCut = c.files.length >= COMPARE_FILES;
              }
            } catch (err) {
              if (!(err instanceof HttpError && (err.status === 404 || err.status === 422))) throw err;
              baseUnverified = true;
              baseChanged = [];
              baseRemoved = [];
            }
          }
        }
        let headRenamed: { from: string; to: string }[] | null | undefined;
        if (a.since_head !== undefined) {
          if (a.since_head === head) headRenamed = [];
          else {
            try {
              const c = Compare.parse(await gh.get(`${at}/compare/${a.since_head}...${head}`, { per_page: 100 }));
              // Compare is merge-base relative: a head rebased or amended since is no direct old-to-new comparison.
              headRenamed = c.merge_base_commit?.sha === a.since_head && c.files.length < COMPARE_FILES
                ? c.files.flatMap((f) => (f.status === "renamed" && f.previous_filename ? [{ from: f.previous_filename, to: f.filename }] : []))
                : null;
            } catch (err) {
              if (!(err instanceof HttpError && (err.status === 404 || err.status === 422))) throw err;
              headRenamed = null;
            }
          }
        }
        const after = Pr.parse(await gh.get(`${at}/pulls/${a.number}`));
        if (after.head.sha !== head || after.base.ref !== pr.base.ref) continue;
        const baseAfter = z.looseObject({ sha: z.string() }).parse(await gh.get(`${at}/commits/${encodeURIComponent(after.base.ref)}`)).sha;
        if (baseAfter !== base) continue;
        return {
          base, head, merge_base: mergeBase, files, cut,
          ...(baseChanged === undefined ? {} : { base_changed: baseChanged }),
          ...(baseRemoved === undefined ? {} : { base_removed: baseRemoved }),
          ...(baseCut ? { base_cut: true } : {}),
          ...(baseUnverified ? { base_unverified: true } : {}),
          ...(headRenamed === undefined ? {} : { head_renamed: headRenamed }),
        };
      }
      throw new Refused(`${owner}/${name}#${a.number} moved while its changes were read: read it again`);
    },
  ),
  pr_head_moved: read(
    "Whether a pull request's head moved from `from` to `to` only by merging its base branch in: `merges_only` is true when `to` descends from `from` and every commit it gained is either the base branch's own or a merge commit whose merged-in side is on the base branch (GitHub's \"Update branch\", a `merge main`). False for anything else: a commit of its own, a force-push, another branch merged in, more than 1,000 commits either way.",
    z.object({ repo: repoArg, number, from: z.string().regex(/^[0-9a-f]{40}$/), to: z.string().regex(/^[0-9a-f]{40}$/) }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const at = `/repos/${owner}/${name}`;
      const Cmp = z.looseObject({ status: z.string(), total_commits: z.number(), commits: z.array(z.looseObject({ sha: z.string(), parents: z.array(z.looseObject({ sha: z.string() })) })) });
      // A comparison's commits, page by page; undefined for a commit GitHub no longer has (a force-push dropped it) or too long a list.
      const compare = async (range: string) => {
        const commits: z.infer<typeof Cmp>["commits"] = [];
        for (let page = 1; page <= 10; page++) {
          let got: z.infer<typeof Cmp>;
          try {
            got = Cmp.parse(await gh.get(`${at}/compare/${range}`, { per_page: 100, page }));
          } catch (err) {
            if (err instanceof HttpError && err.status === 404) return undefined;
            throw err;
          }
          commits.push(...got.commits);
          if (commits.length >= got.total_commits || !got.commits.length) return commits.length >= got.total_commits ? { status: got.status, commits } : undefined;
        }
        return undefined;
      };
      const pr = z.looseObject({ base: z.looseObject({ ref: z.string() }) }).parse(await gh.get(`${at}/pulls/${a.number}`));
      const base = z.looseObject({ sha: z.string() }).parse(await gh.get(`${at}/commits/${encodeURIComponent(pr.base.ref)}`)).sha;
      const gained = await compare(`${a.from}...${a.to}`);
      if (!gained || gained.status !== "ahead") return { merges_only: false };
      // The base branch's commits `from` lacks: those the merge brought in are among them.
      const brought = await compare(`${a.from}...${base}`);
      if (!brought) return { merges_only: false };
      const theirs = new Set([base, ...brought.commits.map((c) => c.sha)]);
      for (const c of gained.commits.filter((x) => !theirs.has(x.sha))) {
        if (c.parents.length < 2) return { merges_only: false };
        // Each merged-in side is the base branch's: one of its new commits, or an older one its tip contains.
        for (const p of c.parents.slice(1)) {
          if (theirs.has(p.sha)) continue;
          const on = await compare(`${p.sha}...${base}`);
          if (!on || (on.status !== "ahead" && on.status !== "identical")) return { merges_only: false };
        }
      }
      return { merges_only: true };
    },
  ),
  pr_state: read(
    "A pull request you know by number, read first (before any search): as the merge rule sees it: open, merged or closed, title, author (and `author_bot`: whether an App or bot opened it), head commit and branch, draft, from a fork or not (its head repository, and whether maintainers may push to it), labels, whether a review is requested or changes are, whether a person with write access approved it (`approved`), its review threads still open (`open_threads`: id, `comment` for pr_resolve_thread, file, author, `can_resolve`), the task that opened it (`task`, null for a PR no task opened), whether the kernel opened it for the owner's own app code (`published`), GitHub's merge state, its checks by name (newest run each; ask again with `checks_from: next_checks_from` for the rest), `check_summary` over all of them (red, pending or green; the failing names; `complete` false when not every check could be read), the approval check's result (`approval_check`: pass, fail, pending or absent), code review's open important findings and risk tier (null when unknown), and `merge`: what pr_merge would do at its head now (merge, with `via` direct or the merge queue; wait, with `retarget` when the PR it was stacked on merged; fail or done; each with why). With `comments`, also `member_comments`: the members' review threads and conversation comments nobody has answered, and their ids.",
    z.object({ repo: repoArg, number, comments: commentsArg.optional(), checks_from: z.string().min(1).optional().describe("The `next_checks_from` of the previous page: the last check's key, so a page boundary stays put when an earlier check drops out") }),
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const state = await mergeStateOf(gh, { owner, name, number: a.number });
      const pr = state.repository?.pullRequest;
      if (!pr) throw new Refused(`${owner}/${name}#${a.number} not found`);
      const open = pr.state === "OPEN";
      const seen = open ? await reviewForMerge(gh, ctx, { owner, name, number: a.number }, state, pr.headRefOid) : { review: "unchecked" as const, findings: null, tier: null };
      const path = open ? await pathOf(gh, owner, name, state) : { queue: false };
      const comments = a.comments ? await openMemberComments(gh, ctx, owner, name, a.number, a.comments) : undefined;
      // The review threads still open (a repo may require them resolved to merge): each with the comment github_pr_thread_resolve names.
      const open_threads = open ? await openThreads(gh, owner, name, a.number, pr) : [];
      const app = await appApprovals(ctx, `${owner}/${name}`, a.number, pr.headRefOid);
      const verdict = decide(state, pr.headRefOid, seen.review, path);
      // An App approval left on an earlier commit may still count for GitHub's rules: nothing merges until it is dismissed.
      // The App's approval on this head counts only while GitHub still holds that review as an approval (a maintainer may have dismissed it).
      const appHere = app.here && verdict.do === "wait" && verdict.approval === true ? await stillApproved(gh, owner, name, a.number, pr.headRefOid, ctx) : app.here;
      const decided = app.stale && verdict.do === "merge" ? ({ do: "wait", why: STALE_APPROVAL } as const) : verdict;
      // The task that opened it (the code host's own record, written only once GitHub confirmed the open): null for any other PR.
      const opened = (await ctx.db.query("select task_id::text as task from pr_tasks where repo = $1 and number = $2", [`${owner}/${name}`.toLowerCase(), a.number])).rows[0];
      // Opened by the kernel for the owner's app code: the PR GitHub confirmed (its number), or one from a branch recorded and not yet confirmed (a fork's PR of that name is another's).
      const published = !(pr.isCrossRepository ?? false) && pr.headRefName != null && (await ctx.db.query("select 1 from pr_publications where repo = $1 and branch = $2 and (number = $3 or number is null)", [`${owner}/${name}`.toLowerCase(), pr.headRefName, a.number])).rows.length > 0;
      // Checks page by name (the merge rule's own list order): one per name, so a head with hundreds of them still fits a reply.
      // The cursor is the last name read, never an index: when a check earlier in the list drops out between calls a positional
      // cursor would skip the name that moved into its place, while a name cursor carries on after the one it names.
      const named = checksOf(pr, path.required);
      // The cursor key (kind and name) stays out of the reply: it is there to resume after the one entry it names, not to be read.
      const shown = named.map(({ name, status, required }) => ({ name, status, ...(required === false ? { required: false as const } : {}) }));
      const found = a.checks_from === undefined ? -1 : named.findIndex((c) => c.key === a.checks_from);
      const from = found + 1;
      let end = from, bytes = 0;
      for (; end < named.length; end++) {
        const n = JSON.stringify(shown[end]).length + 1;
        if (end > from && bytes + n > CHECK_PAGE_BYTES) break;
        bytes += n;
      }
      return {
        untrusted: UNTRUSTED,
        published,
        task: typeof opened?.task === "string" ? opened.task : null,
        state: pr.state,
        head: pr.headRefOid,
        head_ref: pr.headRefName ?? null,
        base_ref: pr.baseRefName,
        base_sha: pr.baseRefOid && SHA.test(pr.baseRefOid) ? pr.baseRefOid : null,
        title: pr.title ?? null,
        author: pr.author?.login ?? null,
        author_bot: pr.author?.__typename === "Bot",
        draft: pr.isDraft ?? false,
        fork: pr.isCrossRepository ?? false,
        head_repo: pr.headRepository?.nameWithOwner ?? null,
        can_modify: pr.maintainerCanModify ?? false,
        labels: (pr.labels?.nodes ?? []).map((l) => l.name),
        merge_state: pr.mergeStateStatus ?? null,
        review_requested: (pr.reviewRequests?.totalCount ?? 0) > 0,
        // A writer's latest opinionated review is an approval (the reviews GitHub counts, bots and readers apart).
        approved: (pr.latestOpinionatedReviews?.nodes ?? []).some((r) => r.state === "APPROVED"),
        // The App's own approval (recorded when GitHub confirmed it) made on an earlier commit: GitHub may still count it, so Ship dismisses it first.
        stale_app_approval: app.stale,
        // The App's own approval stands on this head: a branch rule that still needs a review needs another reviewer's.
        app_approved_here: appHere,
        open_threads,
        changes_requested: pr.reviewDecision === "CHANGES_REQUESTED" || (pr.latestOpinionatedReviews?.nodes ?? []).some((r) => r.state === "CHANGES_REQUESTED"),
        checks: shown.slice(from, end),
        ...(end < shown.length && end > 0 ? { next_checks_from: named[end - 1]?.key } : {}),
        // The rollup was left cut by a page GitHub would not answer (or kept moving): these checks are a part, never the whole.
        ...(pr.commits?.nodes[0]?.commit.statusCheckRollup?.contexts.pageInfo?.hasNextPage === true ? { checks_cut: true } : {}),
        // The whole list judged once, for a reader that acts on CI (Ship): `checks` above is a page for an agent to read.
        ...checkSummary(pr, path.required),
        open_findings: seen.findings,
        tier: seen.tier,
        ...(comments ? { member_comments: comments.length, open_comments: comments.slice(0, 50) } : {}),
        merge: decided,
      };
    },
  ),
};

export const codehostWrites: Record<string, Write> = {
  repo_create: write(
    "Create a private repository, with a README, in an organization of the install: where the owner's Claude's new app's code goes (propose_module). It changes no code, settings or access elsewhere.",
    z.object({ repo: plainRepo }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("POST", `/orgs/${owner}/repos`, { name, private: true, auto_init: true })] };
    },
    async (a, { ctx }) => {
      // Never the instance repo, and only an organization of the install's own (the kernel's check, as a push's).
      await publishable(ctx, a.repo);
      return a;
    },
  ),
  repo_settings: write(
    "Opt a repository in to deleting merged pull requests' branches (the fleet's own repositories are: Ship's branch sweep reads it).",
    z.object({ repo: plainRepo }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("PATCH", `/repos/${owner}/${name}`, { delete_branch_on_merge: true })] };
    },
    async (a, { ctx }) => {
      await publishable(ctx, a.repo);
      return a;
    },
  ),
  pr_open: write(
    "Open a pull request, signed by you, from a branch of the same repository (agent/<task number>/<topic>, already pushed with code.publish) into its default branch, or `base`. Returns GitHub's PR (number, html_url). Once GitHub confirms it, this task is the PR's owner, so later pushes onto the branch land.",
    openInput,
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      await checkText(ctx, `${owner}/${name}`, a);
      return { requests: [request("POST", `/repos/${owner}/${name}/pulls`, { title: a.title, head: a.head, base: a.base, body: a.body, ...(a.draft === undefined ? {} : { draft: a.draft }) })] };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      // Right before sending, only what can change while it waited: the repo's scope (the branch, base and signed text
      // were settled at intent, and the sender may be a chat's self-task, not the task whose namespace it is).
      await publishable(ctx, repo, recheck ? undefined : a.head);
      const base = a.base ?? (await defaultBranch(gh, owner, name));
      if (base === a.head) throw new Refused(`\`${a.head}\` is the PR's own base: publish a branch and open the PR from it`);
      // The task owns the branch's PR only if it opens the first: an open one, into any repository of the fork network,
      // is someone's to verify, never this task's.
      const open = (await branchRef(gh, owner, name, a.head))?.associatedPullRequests.nodes[0];
      if (open) throw new Refused(`#${open.number} (${open.baseRepository.nameWithOwner}) is already open from \`${a.head}\`: push to it, or open from a new branch`);
      // An issue another open PR here already declares it closes has an answer in flight: this task joins that PR or drops its work.
      // Asked again right before sending: a rival may have opened while the write waited.
      const issues = closedIssues(`${a.title}\n${a.body}`, repo);
      const claimed = issues.length ? await claimedBy(gh, owner, name, issues, a.head, base) : undefined;
      if (claimed) throw new Refused(`#${claimed.number} is already open and closes #${claimed.issue}: read it, and comment there or push to its branch if it needs a change, or drop this work. Open another PR only for a different issue`);
      if (recheck) return a;
      // The open's own mark, in a comment GitHub doesn't render: how a lost answer is proved this write's PR.
      const clean = await cleanText(ctx, repo, a);
      return { ...clean, body: `${clean.body}\n\n<!-- ${openMark(ctx.call.ref?.task ?? "module", repo, { head: a.head, base, title: clean.title })} -->`, repo, base };
    },
  ),
  pr_update: write(
    "Change the title, description (signed by you) or base branch of a pull request this task opened.",
    updateInput,
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      if (a.title === undefined && a.body === undefined && a.base === undefined) throw new Refused("give a title, body or base to change");
      await checkText(ctx, `${owner}/${name}`, a);
      return { requests: [request("PATCH", `/repos/${owner}/${name}/pulls/${a.number}`, { ...(a.title === undefined ? {} : { title: a.title }), ...(a.body === undefined ? {} : { body: a.body }), ...(a.base === undefined ? {} : { base: a.base }) })] };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      await publishable(ctx, repo);
      // A change decided on the PR's title (a module's own title fix) waits on nobody's edit: once a person changed it, it stays.
      if (a.if_title !== undefined) {
        const now = z.looseObject({ title: z.string() }).parse(await gh.get(`/repos/${owner}/${name}/pulls/${a.number}`)).title;
        if (now !== a.if_title) throw new Refused(`${repo}#${a.number}'s title changed since this edit was decided: nothing was sent`);
      }
      // Right before sending the scope and the title are asked again: ownership and text were settled at intent.
      if (recheck) return a;
      // A task changes only a PR it opened (recorded when GitHub confirmed it), never someone else's.
      const task = ctx.call.ref?.task;
      if (task) {
        const { rows } = await ctx.db.query("select 1 from pr_tasks where repo = $1 and number = $2 and task_id::text = $3", [repo.toLowerCase(), a.number, task]);
        // Or one Ship filed a fix task for: that task works on the PR, so it keeps the PR's title and description true (a base change stays the opener's).
        if (!rows.length && !(a.base === undefined && (await filedFix(gh, ctx, owner, name, a.number)))) throw new Refused(`${repo}#${a.number} isn't a pull request this task opened or fixes: comment on it instead`);
      }
      return { ...(await cleanText(ctx, repo, a)), repo };
    },
  ),
  pr_merge: write(
    "Merge a pull request at the head you name, once it is ready: open on the default branch, still at that head, every check on the head green, code review's verdict passing it, and GitHub able to merge it. On a branch whose rules require the merge queue, it enters the queue at that head instead (GitHub merges it once the queue's checks pass). If it isn't ready the call is refused with why (`wait: …` comes right by itself, so ask again later; `fail: …` needs a fix). Nothing here updates, rebases or re-runs a PR.",
    mergeInput,
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      // The queue is entered through GitHub's `enqueuePullRequest`, bound to the head (`expectedHeadOid`); its commit is the
      // queue's, so it carries no mark. GitHub refuses an App on its async merge API, and GraphQL goes as the owner's sign-in.
      if (a.pr_id) return { requests: [request("POST", "/graphql", { query: ENQUEUE, variables: { pr: a.pr_id, head: a.head } })] };
      // A PR GitHub counts part of a stack is queued only through its async merge API (`merge_action: merge_queue`, bound to the head,
      // no bypass). The App is refused there, so that route is not one of the App's (manifest `app.routes`): the owner's sign-in sends it.
      // A 202 is GitHub accepting the request, not a merge: the PR's own state says when it is in the queue.
      if (a.stack && a.method && !a.mark) return { requests: [request("PUT", `/repos/${owner}/${name}/pulls/${a.number}/merge-async`, { sha: a.head, merge_action: a.stack })] };
      if (!a.method || !a.mark) throw new Refused("the merge was not checked: ask for it again");
      // `workflows` only when this PR's diff changes one: the route names it as the ceiling, so an installation short of it
      // still merges every other PR as the App. An unread list refuses the merge: it is never filed as the owner because a
      // read happened to fail.
      const changed = await changesWorkflows(gh, owner, name, a.number);
      if (changed === undefined) throw new Refused(`could not read ${owner}/${name}#${a.number}'s changed files, so the merge was not filed: ask for it again`);
      const narrowed = changed ? {} : { permissions: ["contents"] };
      return { requests: [{ ...request("PUT", `/repos/${owner}/${name}/pulls/${a.number}/merge`, { sha: a.head, merge_method: a.method, commit_message: a.mark }), ...narrowed }] };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      const state = await mergeStateOf(gh, { owner, name, number: a.number });
      const path = await pathOf(gh, owner, name, state);
      // GitHub's side first: a PR that can't merge anyway says why without asking code review.
      const pre = decide(state, a.head, "unchecked", path, a.stop_label);
      const d = pre.do === "wait" && pre.why === UNCHECKED ? decide(state, a.head, (await reviewForMerge(gh, ctx, { owner, name, number: a.number }, state, a.head)).review, path, a.stop_label) : pre;
      if (d.do !== "merge") throw new Refused(`${d.do === "done" ? "done" : d.do}: ${owner}/${name}#${a.number} ${d.why}`);
      if ((await appApprovals(ctx, `${owner}/${name}`, a.number, a.head)).stale) throw new Refused(`wait: ${owner}/${name}#${a.number} ${STALE_APPROVAL}`);
      const { mark: kept, pr_id: _id, ...rest } = a;
      // A stack ask is for entering the queue: a branch whose queue rule went away since is not a reason to merge directly.
      if (a.stack && d.via !== "queue") throw new Refused(`${owner}/${name}#${a.number} no longer goes through a merge queue: nothing was queued`);
      if (d.via === "queue") {
        // Once in, the PR's own state says so (`isInMergeQueue`), so it is never asked again while queued.
        const id = state.repository?.pullRequest?.id;
        if (!id) throw new Refused(`${owner}/${name}#${a.number}'s id could not be read: nothing was queued`);
        return { ...rest, repo: `${owner}/${name}`, method: d.method, ...(a.stack ? {} : { pr_id: id }) };
      }
      // The mark is how a lost answer is proved this task's merge, never another actor's. The recheck before sending keeps
      // the decided mark, whoever sends it (a chat's self-task resuming the owner's decision).
      // A module's own merge has no task: its `ask` makes each write's mark its own (a retry at the same head is another
      // write, never proved by this one's merge) and the same on a replay of that write.
      if (!ctx.call.ref?.task && !a.ask) throw new Refused("a module's own merge names its ask (its event position), so its mark is its own");
      const mark = recheck && kept ? kept : markOf(ctx.call.ref?.task ?? `module:${a.ask}`, `${owner}/${name}`, a.number, a.head);
      return { ...rest, repo: `${owner}/${name}`, method: d.method, mark };
    },
  ),
  pr_hold: write(
    `Hold a pull request this task opened from every automatic merge (Ship's, the queue's): the \`${HOLD_LABEL}\` label goes on and a PR already in the merge queue leaves it, since the label alone doesn't stop a queued merge. Use it when the task says the PR must wait for something outside it (an owner decision, a host step). \`hold: false\` lifts the hold once the wait is over, but only a label this tool put on: one a person put on stays theirs. Reversible, no text.`,
    holdInput,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.label) throw new Refused("the hold was not checked: ask for it again");
      const base = `/repos/${owner}/${name}/issues/${a.number}/labels`;
      // The label first, so Ship cannot queue the PR again between the two; a dequeue that failed is asked again (the label is already on, and the record below says it is ours).
      const requests = [
        ...(a.label === "add" ? [request("POST", base, { labels: [HOLD_LABEL] })] : []),
        ...(a.label === "remove" ? [request("DELETE", `${base}/${encodeURIComponent(HOLD_LABEL)}`)] : []),
        ...(a.pr_id ? [request("POST", "/graphql", { query: DEQUEUE, variables: { id: a.pr_id } })] : []),
      ];
      if (!requests.length) throw new Refused("the hold was not checked: ask for it again");
      return { requests };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      const key = repo.toLowerCase();
      await publishable(ctx, repo);
      // A task holds only a PR it opened (recorded when GitHub confirmed it); the sender of a recheck may be a chat's self-task resuming it.
      if (!recheck) {
        const task = ctx.call.ref?.task;
        if (!task) throw new Refused("a hold is a task's: only the task that opened a pull request holds it");
        const { rows } = await ctx.db.query("select 1 from pr_tasks where repo = $1 and number = $2 and task_id::text = $3", [key, a.number, task]);
        if (!rows.length) throw new Refused(`${repo}#${a.number} isn't a pull request this task opened: ask the task that did`);
      }
      // A hold reads the state, labels and queue alone: a cut check rollup is never paged for it.
      const pr = (await mergeStateOf(gh, { owner, name, number: a.number, contexts: false })).repository?.pullRequest;
      if (!pr) throw new Refused(`${repo}#${a.number} not found`);
      if (pr.state !== "OPEN") throw new Refused(`${repo}#${a.number} is ${pr.state.toLowerCase()}: nothing to hold`);
      if (pr.labels?.pageInfo?.hasNextPage) throw new Refused(`${repo}#${a.number} has more than 100 labels, so its hold can't be read`);
      const present = (pr.labels?.nodes ?? []).some((l) => isHold(l.name));
      // The label is ours only while this tool's own record says so; one already on, with no record, is a person's.
      const ours = (await ctx.db.query("select 1 from pr_holds where repo = $1 and number = $2", [key, a.number])).rows.length > 0;
      const { label: _label, pr_id: _id, ...rest } = a;
      if (a.hold === false) {
        if (!ours) throw new Refused(`${repo}#${a.number} carries no hold of this tool's${present ? `: its \`${HOLD_LABEL}\` label is a person's, so it stays` : ""}`);
        if (!present) {
          await ctx.db.query("delete from pr_holds where repo = $1 and number = $2", [key, a.number]);
          throw new Refused(`${repo}#${a.number}'s hold was already lifted`);
        }
        return { ...rest, repo, label: "remove" };
      }
      // A PR in the merge queue leaves it, whoever put the label on.
      const queued = pr.isInMergeQueue === true;
      if (queued && !pr.id) throw new Refused(`${repo}#${a.number}'s id could not be read: nothing was dequeued`);
      if (present && !queued) throw new Refused(`${repo}#${a.number} is already held (\`${HOLD_LABEL}\`)`);
      // The label this call puts on is ours from here: recorded before it is sent, so a dequeue that fails after it leaves the label lifted by `hold: false`
      // (a label that never went on is cleared by the lift's own check).
      const task = ctx.call.ref?.task;
      if (!present && !recheck && task) await ctx.db.query("insert into pr_holds (repo, number, task_id) values ($1, $2, $3) on conflict (repo, number) do update set task_id = excluded.task_id, held_at = now()", [key, a.number, task]);
      return { ...rest, repo, label: present ? "keep" : "add", ...(queued && pr.id ? { pr_id: pr.id } : {}) };
    },
  ),
  pr_retarget: write(
    "Move a stacked pull request onto the repository's default branch once the pull request it stood on merged there (pr_state's `merge.retarget`). Its head stays; bring the default branch into it before it merges.",
    retargetInput,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.base) throw new Refused("the retarget was not checked: ask for it again");
      return { requests: [request("PATCH", `/repos/${owner}/${name}/pulls/${a.number}`, { base: a.base })] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      // A retarget reads the state and the stack's parent alone: its verdict returns before any check is judged.
      const state = await mergeStateOf(gh, { owner, name, number: a.number, contexts: false });
      const pr = state.repository?.pullRequest;
      if (!pr) throw new Refused(`${owner}/${name}#${a.number} not found`);
      if (pr.baseRefName === state.repository?.defaultBranchRef?.name) throw new Refused(`${owner}/${name}#${a.number} has nothing to retarget: it is on the default branch`);
      // Asked at intent and again right before sending: only a PR whose parent merged into the default branch moves.
      const d = decide(state, pr.headRefOid, "unchecked", await pathOf(gh, owner, name, state));
      if (d.do !== "wait" || !d.retarget) throw new Refused(`${owner}/${name}#${a.number} has nothing to retarget: ${d.do === "merge" ? "it is on the default branch" : d.why}`);
      return { ...a, repo: `${owner}/${name}`, base: d.retarget };
    },
  ),
  pr_request_review: write(
    "Ask the people best placed to review a pull request for their review, at its head: GitHub's own suggested reviewers for it, then the people who approved the repository's recent merged pull requests; at most two, each with write access, never its author or its head commit's author, never a bot. Refused when the PR closed or moved, a review is already asked of anyone (code owners included), or nobody fits. Reversible, no text.",
    z.object({ repo: repoArg, number, head: z.string().min(1).max(64) }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const Login = z.object({ login: z.string() }).nullish();
      const d = z.object({
        repository: z.object({
          pullRequest: z.object({
            state: z.string(),
            headRefOid: z.string(),
            author: Login,
            reviewRequests: z.object({ totalCount: z.number() }),
            commits: z.object({ nodes: z.array(z.object({ commit: z.object({ author: z.object({ user: Login }).nullish() }) })) }),
            suggestedReviewers: z.array(z.object({ reviewer: Login })).default([]),
          }).nullable(),
          pullRequests: z.object({ nodes: z.array(z.object({ reviews: z.object({ nodes: z.array(z.object({ author: z.object({ login: z.string(), __typename: z.string().optional() }).nullish() })) }).nullish() })) }),
        }).nullable(),
      }).parse(await gh.graphql("review_candidates", { owner, name, number: a.number }));
      const pr = d.repository?.pullRequest;
      if (!pr) throw new Refused(`${owner}/${name}#${a.number} not found`);
      if (pr.state !== "OPEN") throw new Refused(`${owner}/${name}#${a.number} is ${pr.state.toLowerCase()}: no review to ask`);
      if (pr.headRefOid !== a.head) throw new Refused(`${owner}/${name}#${a.number} moved past \`${a.head.slice(0, 12)}\`: asked again at its new head`);
      if (pr.reviewRequests.totalCount > 0) throw new Refused(`a review is already asked on ${owner}/${name}#${a.number}`);
      const not = new Set([pr.author?.login, pr.commits.nodes[0]?.commit.author?.user?.login].filter((x): x is string => Boolean(x)).map((x) => x.toLowerCase()));
      // Suggested first (GitHub ranks them by the PR's own files), then recent approvers, newest first; the first two with write access.
      const recent = [...(d.repository?.pullRequests.nodes ?? [])].reverse().flatMap((p) => (p.reviews?.nodes ?? []).filter((r) => r.author?.__typename !== "Bot").map((r) => r.author?.login));
      const seen = new Set<string>();
      const candidates = [...pr.suggestedReviewers.map((s) => s.reviewer?.login), ...recent].filter((l): l is string => {
        if (!l || l.endsWith("[bot]") || not.has(l.toLowerCase()) || seen.has(l.toLowerCase())) return false;
        seen.add(l.toLowerCase());
        return true;
      });
      const reviewers: string[] = [];
      for (const login of candidates.slice(0, 8)) {
        if (reviewers.length >= 2) break;
        try {
          const p = Permission.parse(await gh.get(`/repos/${owner}/${name}/collaborators/${encodeURIComponent(login)}/permission`));
          if (p.permission === "admin" || p.permission === "write") reviewers.push(login);
        } catch (err) {
          if (!(err instanceof HttpError && err.status === 404)) throw err;
        }
      }
      if (!reviewers.length) throw new Refused(`nobody fits on ${owner}/${name}: no suggested or recent reviewer with write access other than its author`);
      return { requests: [request("POST", `/repos/${owner}/${name}/pulls/${a.number}/requested_reviewers`, { reviewers })] };
    },
    // Right before sending: still open at the head it was decided on, and still nobody asked (the endpoint is not head-bound).
    async (a, { gh }, recheck) => {
      if (!recheck) return a;
      const { owner, name } = splitRepo(a.repo);
      const pr = z.looseObject({ state: z.string(), head: z.looseObject({ sha: z.string() }), requested_reviewers: z.array(z.unknown()).default([]), requested_teams: z.array(z.unknown()).default([]) }).parse(await gh.get(`/repos/${owner}/${name}/pulls/${a.number}`));
      if (pr.state !== "open" || pr.head.sha !== a.head) throw new Refused(`${owner}/${name}#${a.number} closed or moved since the review was decided: nothing was sent`);
      if (pr.requested_reviewers.length + pr.requested_teams.length > 0) throw new Refused(`a review was asked on ${owner}/${name}#${a.number} since: nothing was sent`);
      return a;
    },
  ),
  pr_resolve_thread: write(
    "Resolve a pull request's review thread by its root comment (pr_state's `open_threads`): a repo may require resolved threads to merge. Reversible, no text; refused where the token can't resolve it.",
    z.object({ repo: repoArg, number, comment: z.number().int().min(1) }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const thread = (await threads({ owner, repo: name, number: a.number }, gh)).find((t) => t.comment === a.comment);
      if (!thread) throw new Refused(`no review thread with the root comment ${a.comment} on ${owner}/${name}#${a.number}`);
      if (thread.resolved) throw new Refused(`the thread of comment ${a.comment} is already resolved`);
      if (!thread.canResolve) throw new Refused(`the thread of comment ${a.comment} is one this token can't resolve: a person resolves it`);
      return { requests: [request("POST", "/graphql", { query: MUTATIONS.resolve, variables: { thread: thread.id } })] };
    },
  ),
  pr_close: write(
    "Close a pull request without merging it. Its branch stays.",
    closeInput,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("PATCH", `/repos/${owner}/${name}/pulls/${a.number}`, { state: "closed" })] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      // A module's own close (a quiet PR's) has no task to answer for it: it is bound to the head and the author's quiet
      // spell it was decided on, checked at intent and again right before sending.
      if (!ctx.call.ref?.task && (!a.head || !a.quiet_since || !a.reminded)) throw new Refused("a module's own close names the head, the author's last activity and the reminder it was decided on");
      if (a.reminded && !a.quiet_since) throw new Refused("a close bound to a reminder names the author's last activity (quiet_since) it follows");
      if (a.reminded && a.quiet_since && !(await remindedBetween(gh, owner, name, a.number, { ...a.reminded, since: a.quiet_since })))
        throw new Refused(`${owner}/${name}#${a.number} has no reminder of ours posted since the author's last activity and old enough: it stays open`);
      if (a.head && a.quiet_since) await stillQuiet(gh, owner, name, a.number, a.head, a.quiet_since);
      return { ...a, repo: `${owner}/${name}` };
    },
  ),
  branch_delete: write(
    "Delete a branch of a repository whose pull request merged or closed at its tip, never its default branch, at the tip you name (branch_sweep's `tip`; the branch's current tip when left out), checking the PR by `pr` when given: GitHub deletes it only while it is still there, so a later push keeps it. Do it once its PR merged or closed.",
    branchInput,
    async (a) => {
      if (!a.tip || !a.ref || !a.repo_id) throw new Refused("the deletion was not checked: ask for it again");
      return { requests: [request("POST", "/graphql", { query: UPDATE_REFS, variables: { repo: a.repo_id, ref: a.ref, before: a.tip } })] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      if ((await defaultBranch(gh, owner, name)) === a.branch) throw new Refused(`\`${a.branch}\` is ${owner}/${name}'s default branch: it is never deleted`);
      const ref = await branchRef(gh, owner, name, a.branch);
      if (!ref?.repoId) throw new Refused(`${owner}/${name} has no branch \`${a.branch}\``);
      // Bound to the tip it was decided on: a branch that moved (new work on it) is not deleted.
      const tip = a.tip ?? ref.target.oid;
      if (ref.target.oid !== tip) throw new Refused(`\`${a.branch}\` is at \`${ref.target.oid.slice(0, 12)}\`, not \`${tip.slice(0, 12)}\`: it moved, so it is not deleted`);
      // Only a closed or merged PR's head of this repository: its commits stay at refs/pull/<n>/head, so nothing is lost.
      const repoName = `${owner}/${name}`.toLowerCase();
      if (a.pr === undefined) {
        if (!(ref.closed?.nodes ?? []).some((p) => p.headRefOid === tip && p.baseRepository?.nameWithOwner.toLowerCase() === repoName)) throw new Refused(`\`${a.branch}\` at \`${tip.slice(0, 12)}\` is no closed or merged pull request's head here: its commits would be lost, so it is not deleted`);
      } else {
        // The PR the sweep matched is checked by its own number: GitHub caps the association list at 20 by update time.
        const pr = z
          .looseObject({
            state: z.string(),
            merged: z.boolean().optional(),
            head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
          })
          .parse(await gh.get(`/repos/${owner}/${name}/pulls/${a.pr}`));
        const closed = pr.state.toLowerCase() === "closed" || pr.state.toLowerCase() === "merged" || pr.merged === true;
        if (!closed) throw new Refused(`${owner}/${name}#${a.pr} is ${pr.state.toLowerCase()}: only a closed or merged pull request's head is deleted`);
        if (pr.head.sha !== tip) throw new Refused(`${owner}/${name}#${a.pr} is at \`${pr.head.sha.slice(0, 12)}\`, not \`${tip.slice(0, 12)}\`: \`${a.branch}\` is not that pull request's head, so it is not deleted`);
        if (pr.head.ref !== a.branch) throw new Refused(`${owner}/${name}#${a.pr} is from \`${pr.head.ref}\`, not \`${a.branch}\`: it is not that branch's pull request, so the branch is not deleted`);
        if (pr.head.repo?.full_name.toLowerCase() !== repoName) throw new Refused(`${owner}/${name}#${a.pr} was opened from \`${pr.head.repo?.full_name ?? "a deleted repository"}\`, not ${owner}/${name}: a fork's branch is not deleted here`);
      }
      const from = ref.associatedPullRequests.nodes[0];
      if (from) throw new Refused(`#${from.number} (${from.baseRepository.nameWithOwner}) is open from \`${a.branch}\`: it is not deleted`);
      if (await baseInUse(gh, owner, name, a.branch)) throw new Refused(`an open pull request is based on \`${a.branch}\`: it is not deleted`);
      return { ...a, repo: `${owner}/${name}`, tip, ref: `refs/heads/${a.branch}`, repo_id: ref.repoId };
    },
  ),
};

const PullState = z.looseObject({ state: z.string(), merged: z.boolean(), merge_commit_sha: z.string().nullish(), head: z.looseObject({ sha: z.string() }) });
const Commit = z.looseObject({ sha: z.string(), commit: z.looseObject({ message: z.string() }) });
// `unsupported`: no proof of this write exists, so none is coming; `unknown`: not proven yet.
export type Proof = { state: "delivered"; result: unknown } | { state: "resume"; from: number } | { state: "failed" | "unknown" | "unsupported" };

/**
 * What a write whose answer was lost did (`hook:status`).
 * - An open: the PR open from its branch into its repository whose body carries this write's own mark.
 * - A merge: the PR merged at its head with this write's own mark in its merge commit.
 * - A product issue report: this write's signed report on the issue or comment its plan names, or on one found by fingerprint.
 * Anything else (not there yet, merged by anyone else, a commit that can't be read) is unknown; any other write has no proof.
 */
export async function proveWrite(tool: string, args: unknown, rendered: unknown, c: Ctx): Promise<Proof> {
  if (tool === "pr_open") {
    const a = Opened.safeParse(args);
    // The mark appended last is this write's, whatever an earlier description copied in carries.
    const mark = [...(a.data?.body.matchAll(OPEN_MARK) ?? [])].at(-1)?.[1];
    if (!a.success || !mark) return { state: "unknown" };
    const { owner, name } = splitRepo(a.data.repo);
    const pr = (await branchRef(c.gh, owner, name, a.data.head))?.associatedPullRequests.nodes[0];
    const ours = pr && pr.baseRepository.nameWithOwner.toLowerCase() === `${owner}/${name}`.toLowerCase() && pr.body.includes(mark);
    return ours ? { state: "delivered", result: { number: pr.number, html_url: pr.url } } : { state: "unknown" };
  }
  if (tool === "github_product_issue") {
    const proof = await proveProductIssue(args, rendered, c);
    return proof ?? { state: "unknown" };
  }
  if (tool !== "pr_merge") return { state: "unsupported" };
  const a = mergeInput.safeParse(args);
  if (!a.success || !a.data.mark) return { state: "unknown" };
  const { owner, name } = splitRepo(a.data.repo);
  const pr = PullState.parse(await c.gh.get(`/repos/${owner}/${name}/pulls/${a.data.number}`));
  // Unmerged proves nothing: the merge may still be landing.
  if (!pr.merged || !pr.merge_commit_sha || pr.head.sha !== a.data.head) return { state: "unknown" };
  let commit: z.infer<typeof Commit>;
  try {
    commit = Commit.parse(await c.gh.get(`/repos/${owner}/${name}/commits/${pr.merge_commit_sha}`));
  } catch (e) {
    if (e instanceof HttpError) return { state: "unknown" };
    throw e;
  }
  const ours = commit.commit.message.split("\n").some((line) => line.trim() === a.data.mark);
  if (!ours) return { state: "unknown" };
  // Proved here, so the delivered hook never runs for it: the merge is said now, under the same id.
  const result = { merged: true, sha: commit.sha };
  // Saying it can't unprove it: a failed announcement leaves the merge to the feed's next poll.
  await announce(tool, args, result, c.ctx).catch((e: unknown) => console.error(`github: the proved merge of ${a.data.repo}#${a.data.number} was not announced: ${String(e)}`));
  return { state: "delivered", result };
}

const Opened = z.object({ repo: z.string(), head: z.string(), body: z.string() });
const Merged = z.looseObject({ sha: z.string(), merged: z.literal(true) });
const Changed = z.object({ repo: z.string(), number: z.number().int(), head: z.string().optional(), base: z.string().optional() });
const PR_CHANGED = "codehost.pr_changed";

/**
 * The fleet's own PR changes, said at once (`codehost.pr_changed`), so a subscriber re-rounds without waiting for the change
 * feed's next poll, which then announces the change in its own shape. Its own kind, so no feed subscriber reads a partial PR
 * record as the PR's state. A queue entry is not a merge: nothing is said until GitHub merges it.
 */
async function announce(tool: string, args: unknown, result: unknown, ctx: HostApi): Promise<void> {
  const a = Changed.safeParse(args);
  if (!a.success) return;
  const repo = a.data.repo.toLowerCase();
  const n = a.data.number;
  const merge = tool === "pr_merge" ? Merged.safeParse(result) : undefined;
  const change =
    merge?.success ? { change: "merged", head: a.data.head, merge_sha: merge.data.sha, key: merge.data.sha }
    : tool === "pr_close" ? { change: "closed", key: ctx.call.effectKey ?? ctx.call.id }
    : tool === "pr_retarget" ? { change: "retargeted", base_ref: a.data.base, key: ctx.call.effectKey ?? ctx.call.id }
    : undefined;
  if (!change) return;
  const { key, ...data } = change;
  // `parent`: the task that opened the PR, when one did, so its journey joins that task's.
  const { rows } = await ctx.db.query("select task_id::text as task from pr_tasks where repo = $1 and number = $2", [repo, n]);
  const parent = typeof rows[0]?.task === "string" ? rows[0].task : null;
  const id = `${repo}#${n}:${data.change}:${key}`;
  await ctx.events.append({ kind: PR_CHANGED, sourceId: id, body: { resource: repo, id, kind: PR_CHANGED, url: `https://github.com/${repo}/pull/${n}`, data: { number: n, subject: `pr:${repo}#${n}`, parent, ...data } } });
}
const Created = z.looseObject({ number: z.number().int().positive() });

/** `hook:delivered`: a PR GitHub confirmed opening is recorded with its number and the task that opened it (the write's own,
 *  never the attempt that happened to send it, such as a chat's self-task resuming an owner's decision). */
export async function recordDelivered(tool: string, args: unknown, result: unknown, task: string | null, ctx: HostApi): Promise<void> {
  await announce(tool, args, result, ctx);
  if (tool === "github_product_issue") return recordProductSuccessor(args, result, ctx);
  if (tool === "pr_hold") return recordLift(args, ctx);
  if (tool === "pr_approve") return recordApproval(args, result, ctx);
  if (tool !== "pr_open") return;
  const a = Opened.safeParse(args);
  const pr = Created.safeParse(result);
  if (!a.success || !pr.success || !task) return;
  await ctx.db.query("insert into pr_tasks (repo, number, branch, task_id) values ($1, $2, $3, $4) on conflict (repo, number) do nothing", [a.data.repo.toLowerCase(), pr.data.number, a.data.head, task]);
}

const Approved = z.object({ repo: z.string(), number: z.number().int(), head: z.string(), dismiss: z.array(z.number().int()).default([]), dismiss_only: z.boolean().optional() });
/** An approval GitHub confirmed: the earlier ones it dismissed are forgotten, and its own review id is recorded with the head it stands on, so it is the App's. */
async function recordApproval(args: unknown, result: unknown, ctx: HostApi): Promise<void> {
  const a = Approved.safeParse(args);
  if (!a.success) return;
  const repo = a.data.repo.toLowerCase();
  if (a.data.dismiss.length) await ctx.db.query("delete from app_approvals where repo = $1 and number = $2 and review_id = any($3::bigint[])", [repo, a.data.number, a.data.dismiss]);
  const r = z.looseObject({ id: z.number().int().positive() }).safeParse(result);
  if (a.data.dismiss_only || !r.success) return;
  await ctx.db.query("insert into app_approvals (repo, number, review_id, head) values ($1, $2, $3, $4) on conflict do nothing", [repo, a.data.number, r.data.id, a.data.head]);
}

const Lifted = z.object({ repo: z.string(), number: z.number().int(), label: z.literal("remove") });
/** A lift GitHub confirmed clears the record of the hold (the label's record is made before it is sent, in the args hook). */
async function recordLift(args: unknown, ctx: HostApi): Promise<void> {
  const a = Lifted.safeParse(args);
  if (a.success) await ctx.db.query("delete from pr_holds where repo = $1 and number = $2", [a.data.repo.toLowerCase(), a.data.number]);
}

/**
 * `codehost:published`: the kernel is opening a pull request for the owner's app code from `branch`, and (with `number`) GitHub confirmed it.
 * The branch is recorded first, so no event for the PR can come before its record; the number then makes that PR, and no later one from the
 * branch, the install's own, and is said at once (`codehost.pr_changed`, `opened`) as the other changes of the install's own PRs are, so Ship
 * takes it up whether or not the feed ever announces its opening (a repository first read after the PR opened only baselines it). Asked again, it records again.
 */
export async function recordPublication(input: unknown, ctx: HostApi): Promise<Record<string, never>> {
  const a = z.object({ repo: z.string().regex(REPO_NAME), branch: z.string().min(1).max(255), number: z.number().int().positive().optional(), head: z.string().regex(/^[0-9a-f]{40}$/).optional() }).parse(input);
  const repo = a.repo.toLowerCase();
  if (a.number === undefined) {
    await ctx.db.query("insert into pr_publications (repo, branch) values ($1, $2) on conflict (repo, branch) do update set number = null, at = now()", [repo, a.branch]);
    return {};
  }
  await ctx.db.query("insert into pr_publications (repo, branch, number) values ($1, $2, $3) on conflict (repo, branch) do update set number = excluded.number, at = now()", [repo, a.branch, a.number]);
  const id = `${repo}#${a.number}:opened:${a.branch}`;
  await ctx.events.append({ kind: PR_CHANGED, sourceId: id, body: { resource: repo, id, kind: PR_CHANGED, url: `https://github.com/${repo}/pull/${a.number}`, data: { number: a.number, subject: `pr:${repo}#${a.number}`, parent: null, change: "opened", head_ref: a.branch, ...(a.head ? { head: a.head } : {}) } } });
  return {};
}

/**
 * `codehost:facts`: a branch is this task's to push onto only while every open PR on it (`open`, as the kernel read them,
 * each with the repository it targets) is one this task opened in this repository. Anything else is the kernel's floor.
 */
export async function publishFacts(input: unknown, ctx: HostApi): Promise<{ adopted?: true }> {
  const q = z.object({ repo: z.string(), branch: z.string(), task: z.string(), open: z.array(z.object({ number: z.number().int(), repo: z.string() })) }).parse(input);
  if (!q.open.length || q.open.some((p) => p.repo.toLowerCase() !== q.repo.toLowerCase())) return {};
  const numbers = q.open.map((p) => p.number);
  const { rows } = await ctx.db.query("select number from pr_tasks where repo = $1 and branch = $2 and task_id::text = $3 and number = any($4::int[])", [q.repo.toLowerCase(), q.branch, q.task, numbers]);
  return rows.length === numbers.length ? { adopted: true } : {};
}
