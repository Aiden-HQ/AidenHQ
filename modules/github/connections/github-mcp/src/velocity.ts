// src_github's velocity data (docs/design/sources.md): per covered repo, pull request reviews, timeline, size and checks, releases,
// deployments and default-branch commits, for delivery metrics (lead time, review wait, CI time, deploy frequency). It is part of the
// one sync pass (sources.ts syncPass), as the owner or the App, background calls with the 20% rate reserve: no second poller, no LLM.
// A repo's first read is 365 days of baseline rows (no change log, never the event log), resumable: each repo's place is its scope row.
// Review comments (no bodies), changed files, more timeline kinds, commit stats, workflow runs and jobs came later: they read with every PR / commit /
// repo read, and old rows are filled by their own walks (`x`, `cstats`, `runs`) limited only by the client's rate reserve, never by restarting the baseline.
import type { Logger } from "pino";
import { capText, USERS, type Row, type SourceStore, type Table, tableDdl } from "@aidenhq/sdk/source-store";
import { aiTools } from "./ai-markers.js";
import { GitHubSignInChanged } from "./client.js";
import type { Projects } from "./projects.js";

type Gh = Pick<Projects, "request" | "account">;

const t = (name: string, key: string[], cols: Record<string, string>): Table => ({ name, key, cols, tracked: [] });
const PR_STAT = t("pr_stat", ["repo", "pr_number"], {
  repo: "text", pr_number: "integer", url: "text", title: "text", labels: "text[]", author: "text", state: "text", draft: "boolean",
  created_at_src: "timestamptz", merged_at: "timestamptz", closed_at: "timestamptz", merged_by: "text", additions: "integer", deletions: "integer",
  changed_files: "integer", commit_count: "integer", first_commit_authored_at: "timestamptz", first_commit_committed_at: "timestamptz",
  head_sha: "text", base_ref: "text", merge_commit_sha: "text", source_updated_at: "timestamptz", author_type: "text", ai_tools: "text[]",
});
const PR_REVIEW = t("pr_review", ["repo", "review_id"], { repo: "text", pr_number: "integer", review_id: "text", reviewer: "text", state: "text", submitted_at: "timestamptz", commit_sha: "text" });
const PR_EVENT = t("pr_event", ["repo", "event_id"], { repo: "text", pr_number: "integer", event_id: "text", kind: "text", actor: "text", subject: "text", at: "timestamptz" });
const CI_CHECK = t("ci_check", ["repo", "pr_number", "head_sha", "check_id"], {
  repo: "text", head_sha: "text", check_id: "text", pr_number: "integer", kind: "text", name: "text", app: "text", status: "text", conclusion: "text", started_at: "timestamptz", completed_at: "timestamptz",
});
export const RELEASE = t("gh_release", ["repo", "release_id"], { repo: "text", release_id: "text", tag: "text", name: "text", draft: "boolean", prerelease: "boolean", target_sha: "text", created_at_src: "timestamptz", published_at: "timestamptz", url: "text" });
const DEPLOYMENT = t("deployment", ["repo", "deployment_id"], { repo: "text", deployment_id: "text", environment: "text", sha: "text", created_at_src: "timestamptz", state: "text", state_at: "timestamptz" });
export const COMMIT = t("repo_commit", ["repo", "sha"], {
  repo: "text", sha: "text", author_login: "text", author_email: "text", authored_at: "timestamptz", committed_at: "timestamptz", pr_number: "integer", is_revert: "boolean", message_line: "text", ai_tools: "text[]",
  additions: "integer", deletions: "integer", changed_files: "integer",
});
// Comment bodies are never read. Ids are GraphQL node ids, like pr_review's: they join across tables.
const PR_COMMENT = t("pr_comment", ["repo", "comment_id"], {
  repo: "text", pr_number: "integer", comment_id: "text", kind: "text", review_id: "text", author: "text", author_type: "text", path: "text", in_reply_to: "text", thread_id: "text", created_at_src: "timestamptz",
});
// GitHub gives who resolved a thread, not when: no resolved_at.
const PR_THREAD = t("pr_thread", ["repo", "thread_id"], { repo: "text", pr_number: "integer", thread_id: "text", is_resolved: "boolean", resolved_by: "text", is_outdated: "boolean", path: "text", comment_count: "integer" });
// The PR's files as of `head_sha`: a push that drops a file removes its row (writePr).
const PR_FILE = t("pr_file", ["repo", "pr_number", "path"], { repo: "text", pr_number: "integer", path: "text", additions: "integer", deletions: "integer", status: "text", previous_path: "text", head_sha: "text" });
const WF_RUN = t("wf_run", ["repo", "run_id"], {
  repo: "text", run_id: "text", workflow: "text", event: "text", head_sha: "text", head_branch: "text", pr_numbers: "integer[]", run_attempt: "integer", status: "text", conclusion: "text",
  created_at_src: "timestamptz", run_started_at: "timestamptz", updated_at_src: "timestamptz", jobs_attempt: "integer", // jobs_attempt: the attempt whose jobs were read
});
const WF_JOB = t("wf_job", ["repo", "job_id"], {
  repo: "text", job_id: "text", run_id: "text", run_attempt: "integer", name: "text", status: "text", conclusion: "text", created_at_src: "timestamptz", started_at: "timestamptz", completed_at: "timestamptz", runner_name: "text",
});
const COVERAGE = t("coverage_repo", ["repo"], {
  repo: "text", default_branch: "text", pushed_at: "timestamptz", prs_from: "timestamptz", prs_done: "boolean", commits_through: "timestamptz", releases_through: "timestamptz", deployments_through: "timestamptz", baselined: "boolean",
  details_done: "boolean", runs_through: "timestamptz", prs_read: "text", commits_read: "text",
});
export const TABLES = [PR_STAT, PR_REVIEW, PR_EVENT, CI_CHECK, RELEASE, DEPLOYMENT, COMMIT, PR_COMMENT, PR_THREAD, PR_FILE, WF_RUN, WF_JOB, COVERAGE];
/** Columns added after a table first shipped: tableDdl only creates, so a warehouse that has the table gets them here (idempotent). */
const ADDED: [Table, string[]][] = [[PR_STAT, ["author_type", "ai_tools"]], [COMMIT, ["ai_tools", "additions", "deletions", "changed_files"]], [COVERAGE, ["details_done", "runs_through", "prs_read", "commits_read"]]];
export const velocityTablesDdl = (schema: string) => [
  ...TABLES.map((x) => tableDdl(schema, x)),
  ...ADDED.flatMap(([x, cols]) => cols.map((c) => `ALTER TABLE ${schema}.${x.name} ADD COLUMN IF NOT EXISTS ${c} ${x.cols[c]};`)),
].join("\n");
/** Bumped when rows must be read again to fill a new column: a repo whose saved place is older starts its 365-day baseline over (upserts; no change log). Rev 3: the baseline grew from 90 to 365 days. */
const READ_REV = 3;
/**
 * The baseline walk generation: bumped when a saved place may claim a baseline part is complete without the rows behind it. Rev 1 places were
 * written before a connection-less page stopped counting as the end of the window (wallet-playground's PRs, bor-ghsa's commits), and a `done`
 * place never re-enters the walk on its own. A repo at an older value is reopened once, so the fixed walk reads it for real (a genuine empty
 * repo is reopened once too, then left alone).
 */
const WALK_REV = 1;
/**
 * The PR reopen-accounting generation: rev 1 counted a targeted reopen when it was queued, so a replay that was never read (the pass budget
 * spent before the walk, or a replay merged onto one already waiting) still spent the bounded counter, and a place could reach `MAX_REOPENS`
 * with no read of its window behind it. Rev 2 counts each reopen at the read that spends it, and a rev 1 counter is reset once (see `prsReopenRev`).
 */
const PR_REOPEN_REV = 2;
/** How many targeted reopens a `done`+`empty` baseline may get before it is trusted as genuinely empty: an empty repo would otherwise be re-read forever. */
const MAX_REOPENS = 3;
/** How long a targeted reopen waits before another (a fixed walk's read failed, and a pass later is owed again, rather than every pass). */
const REOPEN_EVERY = 12 * 3_600_000;

const DAY = 86_400_000;
export const BASELINE_DAYS = 365;
/** A pass's time: its repos not reached stay due (their place is saved), so a slow pass never holds the sync open. */
const BUDGET_MS = 10 * 60_000;
/** Re-read behind a saved position: commits and checks lag a little; a deployment's status settles within a day. Releases are read back the whole baseline window each time (a draft can be published long after it was created; there are few). */
const COMMIT_OVERLAP = 2 * 3_600_000;
const DEPLOYMENT_OVERLAP = DAY;
const RELDEP_EVERY = 3_600_000;
const PR_BATCH = 20;
const REPO_BATCH = 10;
const WALK_PAGE = 25;
/** The smallest page a refused walk page is split down to: a page GitHub answers with an edge error (no item named) is read in smaller reads instead of replayed forever. */
const WALK_PAGE_MIN = 5;
/** The commits walk's page (100 commits, with stats): a page GitHub refuses as too heavy is halved down to this before it is counted as a failed page. */
const COMMIT_PAGE = 100;
const COMMIT_PAGE_MIN = 25;
const QUEUE_LIMIT = 400;
const RUNNING_LIMIT = 100;
const RUNNING_DAYS = 3;
/** A repo pushed to this recently is read again, in case GraphQL's history hadn't caught up with the push when it was read. */
const PUSH_RECHECK = 3_600_000;
const LIVE_OVERLAP = 2 * 3_600_000;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
/** Thrown where a backfill read finds the pass's time used up: the pass ends there and the item is read again next time. The client's reserve is the only other limit: it holds a background call until the limit resets or refuses it when that is past the deadline. */
const timeUp = () => Object.assign(new Error("the pass's time is used"), { timeUp: true, need: { cause: "rate_limited" } });
const usedUp = (e: unknown) => !!(e as { timeUp?: boolean })?.timeUp;
/** Repos read at once in a walk: the reads are latency-bound, and the client keeps the requests in flight under GitHub's secondary limit. */
const READ_POOL = 6;
/** Runs `fn` over the items with up to READ_POOL at once, in order. A task returns true to stop starting more (its walk's `break`); an error also stops it, is passed to `onError` at once and is thrown once the tasks already running have finished. */
async function eachRepo<T>(items: T[], fn: (item: T) => Promise<boolean | void>, onError: (err: unknown) => void): Promise<void> {
  let next = 0;
  let stop = false;
  let failed: { err: unknown } | undefined;
  const worker = async () => {
    while (!stop && next < items.length) {
      try { if (await fn(items[next++]!)) stop = true; } catch (err) { stop = true; failed ??= { err }; onError(err); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_POOL, items.length) }, worker));
  if (failed) throw failed.err;
}
/** The workflow runs and jobs window (21 weeks), how often a repo's newest runs are read, and the overlap behind the saved place. */
const RUN_DAYS = 147;
const RUNS_EVERY = 3_600_000;
const RUN_OVERLAP = 2 * 3_600_000;
/** Jobs are read only for runs this recent (days), on the default branch. */
const JOBS_DAYS = 30;
const JOBS_PER_REPO = 50;
const JOBS_OLDEST = 10;
const UNSETTLED_RUNS = 20;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const realEmail = (e: unknown): string | null => (typeof e === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && !/no-?reply/i.test(e) ? e.toLowerCase() : null);
const lower = (s: unknown) => (typeof s === "string" ? s.toLowerCase() : null);
/** A rate limit the pass can't wait out (its deadline): the pass ends here and resumes next time, it isn't a failure. */
const limited = (e: unknown) => (e as { need?: { cause?: string } })?.need?.cause === "rate_limited";
/** A request-level failure GitHub's edge answered (the client retried it first): a read of a batch this heavy is the likeliest to get one. */
const requestFailure = (e: unknown) => [408, 500, 502, 503, 504].includes(Number((e as { status?: unknown })?.status));
/** The client declined a retry because another account signed in: continuing would read under that account and store its private data
 *  for a pass the old one started, so the pass stops here instead. */
const signInChanged = (e: unknown) => e instanceof GitHubSignInChanged || (e as { signInChanged?: unknown })?.signInChanged === true;
/** A page cursor GitHub no longer accepts (the item it pointed at moved, or the page is gone): retrying the saved place forever never reads past it. */
const rejectedCursor = (e: unknown) => /INVALID_CURSOR_ARGUMENTS|does not appear to be a valid cursor/i.test(String((e as { message?: string })?.message ?? e));
/** A page GitHub refused because the read was too heavy (an edge timeout or 5xx, a node/pagination limit), not because of what it may see: a smaller page can read where this one cannot. */
const heavyPage = (e: unknown) => /answered (408|500|502|503|504)|timeout|timed out|Something went wrong|MAX_NODE_LIMIT_EXCEEDED|EXCESSIVE_PAGINATION|SERVICE_UNAVAILABLE|still in progress/i.test(String((e as { message?: string })?.message ?? e));
/** GitHub no longer resolves the repository itself (deleted, renamed, or no longer visible to the sign-in): no page of its can ever be read. */
const goneRepo = (e: unknown) => { const m = String((e as { message?: string })?.message ?? e); return /NOT_FOUND/.test(m) && /Could not resolve to a Repository/.test(m); };
/** Consecutive passes GitHub may answer "no such repository" for before it is logged as a real gap; its place and baseline are kept either way. */
const GONE_TRIES = 2;

// Node ids, not databaseId: GraphQL's Int is 32-bit and GitHub's check run, review and deployment ids no longer fit it.
const REVIEW = `id state submittedAt author{login __typename ... on User{databaseId}} commit{oid}`;
/** The timeline kinds that came with the first version, and those added later (the details walk reads only the latter for PRs it already has). */
const NEW_TYPES = "HEAD_REF_FORCE_PUSHED_EVENT, LABELED_EVENT, UNLABELED_EVENT, REVIEW_DISMISSED_EVENT, ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT, AUTO_MERGE_ENABLED_EVENT, BASE_REF_CHANGED_EVENT, ASSIGNED_EVENT";
const NEW_ITEM_TYPES = `itemTypes:[${NEW_TYPES}]`;
const ITEM_TYPES = `itemTypes:[REVIEW_REQUESTED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT, ${NEW_TYPES}]`;
const TIMELINE = `__typename
    ... on ReviewRequestedEvent{id createdAt actor{login} requestedReviewer{__typename ... on User{login} ... on Team{slug}}}
    ... on ReadyForReviewEvent{id createdAt actor{login}} ... on ConvertToDraftEvent{id createdAt actor{login}}
    ... on MergedEvent{id createdAt actor{login}} ... on ClosedEvent{id createdAt actor{login}} ... on ReopenedEvent{id createdAt actor{login}}
    ... on HeadRefForcePushedEvent{id createdAt actor{login} afterCommit{oid}} ... on LabeledEvent{id createdAt actor{login} label{name}} ... on UnlabeledEvent{id createdAt actor{login} label{name}}
    ... on ReviewDismissedEvent{id createdAt actor{login} review{author{login}}} ... on AddedToMergeQueueEvent{id createdAt actor{login}} ... on RemovedFromMergeQueueEvent{id createdAt actor{login}}
    ... on AutoMergeEnabledEvent{id createdAt actor{login}} ... on BaseRefChangedEvent{id createdAt actor{login} previousRefName currentRefName}
    ... on AssignedEvent{id createdAt actor{login} assignee{... on User{login} ... on Bot{login} ... on Mannequin{login}}}`;
const CONTEXT = `__typename ... on CheckRun{id name status conclusion startedAt completedAt checkSuite{app{name}}} ... on StatusContext{context state createdAt}`;
const PAGE = `pageInfo{hasNextPage endCursor}`;
// A GraphQL query costs about its connections' sizes summed, over 100: 20 threads of 10 comments each keeps a 20-PR batch near 4 points. Past 20 threads (or 100 comments, 100 files)
// the rest is paged in complete(); a thread's comments beyond 10 stay unread, and `pr_thread.comment_count` says how many there are.
const THREAD = `id isResolved isOutdated path resolvedBy{login} comments(first:10){totalCount nodes{id createdAt path author{login __typename} replyTo{id} pullRequestReview{id}}}`;
const COMMENT = `id createdAt author{login __typename}`;
const FILE = `path additions deletions changeType`;
const DETAIL = `comments(first:100){${PAGE} nodes{${COMMENT}}}
  reviewThreads(first:20){${PAGE} nodes{${THREAD}}}
  files(first:100){${PAGE} nodes{${FILE}}}`;
const PR_FIELDS = `number url title body state isDraft createdAt updatedAt mergedAt closedAt additions deletions changedFiles headRefOid baseRefName mergeCommit{oid}
  author{login __typename ... on User{databaseId}} mergedBy{login} labels(first:20){nodes{name}}
  fc: commits(first:1){totalCount nodes{commit{authoredDate committedDate}}}
  hc: commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){${PAGE} nodes{${CONTEXT}}}}}}}
  reviews(first:100){${PAGE} nodes{${REVIEW}}}
  timelineItems(first:100, ${ITEM_TYPES}){${PAGE} nodes{${TIMELINE}}}
  ${DETAIL}`;
const PR_FRAGMENT = `fragment PR on PullRequest{${PR_FIELDS}}`;
/** What the details walk reads of a PR already in the warehouse: its later timeline kinds, comments, threads and files. */
const PRX_FRAGMENT = `fragment PRX on PullRequest{ number updatedAt headRefOid
  timelineItems(first:100, ${NEW_ITEM_TYPES}){${PAGE} nodes{${TIMELINE}}}
  ${DETAIL} }`;

type Out = { table: Table; row: Row };

const EVENT_KINDS: Record<string, string> = {
  ReviewRequestedEvent: "review_requested", ReadyForReviewEvent: "ready_for_review", ConvertToDraftEvent: "convert_to_draft", MergedEvent: "merged", ClosedEvent: "closed", ReopenedEvent: "reopened",
  HeadRefForcePushedEvent: "head_ref_force_pushed", LabeledEvent: "labeled", UnlabeledEvent: "unlabeled", ReviewDismissedEvent: "review_dismissed", AddedToMergeQueueEvent: "added_to_merge_queue",
  RemovedFromMergeQueueEvent: "removed_from_merge_queue", AutoMergeEnabledEvent: "auto_merge_enabled", BaseRefChangedEvent: "base_ref_changed", AssignedEvent: "assigned",
};
/** What an event is about: a reviewer, a label, the dismissed review's author, an assignee, the pushed-to commit, or a changed base. */
const eventSubject = (e: any): string | null =>
  e.requestedReviewer?.login ?? e.requestedReviewer?.slug ?? e.label?.name ?? e.review?.author?.login ?? e.assignee?.login ?? e.afterCommit?.oid
  ?? (e.previousRefName && e.currentRefName ? `${e.previousRefName}->${e.currentRefName}` : null);
function timelineRows(repo: string, number: number, n: any, out: Out[]) {
  for (const e of n.timelineItems?.nodes ?? []) {
    const kind = EVENT_KINDS[e?.__typename];
    if (!kind || !e.id || !e.createdAt) continue;
    out.push({ table: PR_EVENT, row: { repo, pr_number: number, event_id: e.id, kind, actor: e.actor?.login ?? null, subject: eventSubject(e), at: e.createdAt } });
  }
}
const personType = (a: any) => (a ? (a.__typename === "Bot" || /\[bot\]$/.test(a.login ?? "") ? "Bot" : "User") : null);
/** GraphQL's changeType in REST's words (a copy or a mode change counts as modified). */
const FILE_STATUS: Record<string, string> = { ADDED: "added", DELETED: "removed", RENAMED: "renamed", MODIFIED: "modified", CHANGED: "modified", COPIED: "modified" };
/** Comment, thread and file rows of a PR node (no bodies). */
function detailRows(repo: string, n: any, out: Out[]) {
  const number: number = n.number;
  for (const c of n.comments?.nodes ?? []) {
    if (!c?.id || !c.createdAt) continue;
    out.push({ table: PR_COMMENT, row: { repo, pr_number: number, comment_id: c.id, kind: "issue", review_id: null, author: c.author?.login ?? null, author_type: personType(c.author), path: null, in_reply_to: null, thread_id: null, created_at_src: c.createdAt } });
  }
  for (const th of n.reviewThreads?.nodes ?? []) {
    if (!th?.id) continue;
    out.push({ table: PR_THREAD, row: { repo, pr_number: number, thread_id: th.id, is_resolved: !!th.isResolved, resolved_by: th.resolvedBy?.login ?? null, is_outdated: !!th.isOutdated, path: th.path ?? null, comment_count: th.comments?.totalCount ?? null } });
    for (const c of th.comments?.nodes ?? []) {
      if (!c?.id || !c.createdAt) continue;
      out.push({ table: PR_COMMENT, row: { repo, pr_number: number, comment_id: c.id, kind: "review", review_id: c.pullRequestReview?.id ?? null, author: c.author?.login ?? null, author_type: personType(c.author), path: c.path ?? th.path ?? null, in_reply_to: c.replyTo?.id ?? null, thread_id: th.id, created_at_src: c.createdAt } });
    }
  }
  for (const f of n.files?.nodes ?? []) {
    if (!f?.path) continue;
    out.push({ table: PR_FILE, row: { repo, pr_number: number, path: f.path, additions: f.additions ?? null, deletions: f.deletions ?? null, status: FILE_STATUS[f.changeType] ?? lower(f.changeType), previous_path: null, head_sha: n.headRefOid ?? null } });
  }
}
/** The rows of a PR the details walk read: later timeline kinds, comments, threads and files. */
function prExtraRows(repo: string, n: any): Out[] {
  if (!n || !Number.isInteger(n.number)) throw new Error("malformed pull request");
  const out: Out[] = [];
  timelineRows(repo, n.number, n, out);
  detailRows(repo, n, out);
  return out;
}

/** One pull request's rows: pure, so a malformed one throws before any of it is written. Timestamps are GitHub's. */
function prRows(repo: string, n: any): Out[] {
  if (!n || !Number.isInteger(n.number) || !n.updatedAt || !n.createdAt) throw new Error("malformed pull request");
  const number: number = n.number;
  const out: Out[] = [];
  const person = (a: any) => {
    if (a?.databaseId) out.push({ table: USERS, row: { user_id: String(a.databaseId), handle: a.login, is_bot: a.__typename === "Bot" } });
    return a?.login ?? null;
  };
  const head = n.hc?.nodes?.[0]?.commit;
  const first = n.fc?.nodes?.[0]?.commit;
  out.push({
    table: PR_STAT,
    row: {
      repo, pr_number: number, url: n.url ?? null, title: capText(n.title ?? null, 400).text, labels: (n.labels?.nodes ?? []).map((l: any) => l?.name).filter(Boolean).sort(), author: person(n.author),
      state: lower(n.state), draft: !!n.isDraft, created_at_src: n.createdAt, merged_at: n.mergedAt ?? null, closed_at: n.closedAt ?? null, merged_by: n.mergedBy?.login ?? null,
      additions: n.additions ?? null, deletions: n.deletions ?? null, changed_files: n.changedFiles ?? null, commit_count: n.fc?.totalCount ?? null,
      first_commit_authored_at: first?.authoredDate ?? null, first_commit_committed_at: first?.committedDate ?? null, head_sha: n.headRefOid ?? head?.oid ?? null,
      base_ref: n.baseRefName ?? null, merge_commit_sha: n.mergeCommit?.oid ?? null, source_updated_at: n.updatedAt,
      author_type: personType(n.author), ai_tools: aiTools(n.body),
    },
  });
  for (const r of n.reviews?.nodes ?? []) {
    if (!r?.id || !r.submittedAt) continue; // a pending review isn't submitted yet
    out.push({ table: PR_REVIEW, row: { repo, pr_number: number, review_id: String(r.id), reviewer: person(r.author), state: lower(r.state), submitted_at: r.submittedAt, commit_sha: r.commit?.oid ?? null } });
  }
  timelineRows(repo, number, n, out);
  detailRows(repo, n, out);
  const sha = head?.oid ?? n.headRefOid;
  for (const c of head?.statusCheckRollup?.contexts?.nodes ?? []) {
    if (!sha || !c) continue;
    if (c.__typename === "CheckRun" && c.id) {
      out.push({ table: CI_CHECK, row: { repo, head_sha: sha, check_id: `run:${c.id}`, pr_number: number, kind: "check_run", name: c.name ?? null, app: c.checkSuite?.app?.name ?? null, status: lower(c.status), conclusion: lower(c.conclusion), started_at: c.startedAt ?? null, completed_at: c.completedAt ?? null } });
    } else if (c.__typename === "StatusContext" && c.context) {
      const pending = c.state === "PENDING" || c.state === "EXPECTED";
      out.push({ table: CI_CHECK, row: { repo, head_sha: sha, check_id: `status:${c.context}`, pr_number: number, kind: "status", name: c.context, app: null, status: pending ? "pending" : "completed", conclusion: lower(c.state), started_at: null, completed_at: pending ? null : (c.createdAt ?? null) } });
    }
  }
  return out;
}

function commitRow(repo: string, c: any): Row {
  if (!c?.oid || !c.committedDate) throw new Error("malformed commit");
  const message: string = c.message ?? "";
  return {
    repo, sha: c.oid, author_login: c.author?.user?.login ?? null, author_email: realEmail(c.author?.email), authored_at: c.authoredDate ?? null, committed_at: c.committedDate,
    pr_number: c.associatedPullRequests?.nodes?.[0]?.number ?? null, is_revert: /^Revert "/.test(message) || /This reverts commit/.test(message),
    message_line: capText(c.messageHeadline ?? message.split("\n")[0] ?? null, 400).text, ai_tools: aiTools(message),
    additions: c.additions ?? null, deletions: c.deletions ?? null, changed_files: c.changedFilesIfAvailable ?? null,
  };
}

const releaseRow = (repo: string, r: any): Row => {
  if (!r?.id || !r.createdAt) throw new Error("malformed release");
  return { repo, release_id: String(r.id), tag: r.tagName ?? null, name: capText(r.name ?? null, 400).text, draft: !!r.isDraft, prerelease: !!r.isPrerelease, target_sha: r.tagCommit?.oid ?? null, created_at_src: r.createdAt, published_at: r.publishedAt ?? null, url: r.url ?? null };
};
const deploymentRow = (repo: string, d: any): Row => {
  if (!d?.id || !d.createdAt) throw new Error("malformed deployment");
  return { repo, deployment_id: String(d.id), environment: d.environment ?? null, sha: d.commit?.oid ?? null, created_at_src: d.createdAt, state: lower(d.latestStatus?.state), state_at: d.latestStatus?.createdAt ?? null };
};

const runRow = (repo: string, r: any): Row => {
  if (!r?.id || !r.created_at) throw new Error("malformed workflow run");
  return {
    repo, run_id: String(r.id), workflow: capText(r.name ?? null, 200).text, event: r.event ?? null, head_sha: r.head_sha ?? null, head_branch: r.head_branch ?? null,
    pr_numbers: (r.pull_requests ?? []).map((p: any) => p?.number).filter(Number.isInteger).sort((a: number, b: number) => a - b), run_attempt: r.run_attempt ?? 1, status: r.status ?? null, conclusion: r.conclusion ?? null,
    created_at_src: r.created_at, run_started_at: r.run_started_at ?? null, updated_at_src: r.updated_at ?? null,
  };
};
const jobRow = (repo: string, run: { run_id: string; run_attempt: number }, j: any): Row => ({
  repo, job_id: String(j.id), run_id: run.run_id, run_attempt: j.run_attempt ?? run.run_attempt, name: capText(j.name ?? null, 200).text, status: j.status ?? null, conclusion: j.conclusion ?? null,
  created_at_src: j.created_at ?? null, started_at: j.started_at ?? null, completed_at: j.completed_at ?? null, runner_name: j.runner_name ?? null,
});

type Repo = { full: string; owner: string; name: string; pushed: string | null; branch: string | null };
/** What a read couldn't give, kept in the repo's place so a skipped item is visible instead of silent; `tries` bounds its retries. */
type Unread = { at: string; error: string; tries?: number; /** the page it was on, so the walk replays it (a null node hides which item it was) */ after?: string | null; /** a retried PR's rows are history only if its first read was a baseline one */ history?: boolean };
type State = {
  rev?: number;
  /** GitHub answered "no such repository" for it: it stays covered but doesn't count as fetched until a read of it answers again. */
  goneTries?: number;
  /** The baseline walk generation that wrote this place: a place from an older walk may say a part is complete with none of its rows read, and is reopened once (see `WALK_REV`). */
  walkRev?: number;
  /** The PR reopen-accounting generation this place was brought up to: a counter from an older one is reset once (see `PR_REOPEN_REV`). */
  prsReopenRev?: number;
  // `replay`: pages the walk went past with an item it couldn't read, by page position, read again once their wait has passed.
  // `history`: a skipped baseline page's rows are history when they land; a skipped live page's are news.
  prs?: { from: string; began?: string; after?: string | null; done?: boolean; live?: string; /** a restart at a dead page cursor already tried this baseline: a page that fails again is walked past instead of restarting forever */ restarted?: boolean; unread?: Record<string, Unread>; replay?: Record<string, { after: string | null; at: string; history?: boolean; /** this entry is a targeted reopen of a silent-done window; it is counted when a read spends it */ reopen?: true; /** the page size a replay reads with, once a heavy page was split */ size?: number }>; /** the page size the walk reads with: halved when GitHub refuses a page whole (a query too heavy for its edge, which names no item) */ size?: number; /** a completed read of the whole window with a real connection landed no PRs: the window is genuinely empty, so it is never reopened as a silent-done one */ empty?: string; /** targeted reopens of a done-with-no-rows window (bounded), counted by the reads that spend them */ reopens?: number; auditAt?: string };
  // `stats`: this walk began with the stats in its query (a walk an older version part-read has rows without them).
  // `unread`: a window whose own start page GitHub refused (no cursor to drop): recorded and marked through so the repo can baseline.
  commits?: { through?: string; since?: string; began?: string; after?: string | null; top?: string | null; pushed?: string | null; stats?: boolean; /** the window's start page was refused on every targeted reopen: the window is left through with the refusal kept, so a later overlap read can't claim it empty */ startRefused?: string; /** the page size the walk reads with: halved when GitHub refuses a page whole (an edge 5xx/timeout, which names no item) */ pageSize?: number; /** failed page reads in this window: past UNREAD_TRIES the cursor is dropped and the window read again (counted across the one restart, so a page that keeps refusing can't start over on every restart) */ afterTries?: number; /** the one restart at a refused cursor has been spent: a page that fails again is walked past instead of restarting a second time */ restarted?: boolean; /** a refused window's own start, read again when its hole reopens (kept apart from `since`, which a push retry narrows to the overlap) */ holeSince?: string; unread?: Record<string, Unread>; /** a completed read of the whole window with a real history connection landed no commits: genuinely empty, never reopened as a silent-done one */ empty?: string; /** targeted reopens of a through-at-the-window-start window with no rows (bounded) */ reopens?: number; auditAt?: string };
  // `fresh`: the first read of this window was refused, so rows a later walk of it writes are history until that walk reaches its end.
  // `redo`: the pages skipped after their tries, each read again when its own wait has passed so a refusal that cleared isn't lost for good.
  releases?: { through?: string; after?: string | null; top?: string; unread?: Record<string, Unread>; fresh?: boolean; redo?: Record<string, { after: string | null; at: string; history?: boolean }> };
  deployments?: { through?: string; after?: string | null; top?: string; unread?: Record<string, Unread>; fresh?: boolean; redo?: Record<string, { after: string | null; at: string; history?: boolean }> };
  checked?: string;
  /** The details walk (comments, threads, files and later timeline kinds of PRs read before they existed): newest-updated first back to `from`. */
  x?: { from: string; after?: string | null; done?: boolean; unread?: Record<string, Unread> };
  /** The commit stats walk over the baseline window. `unread` = the window's start page was refused (no cursor to drop): recorded and marked done so it can't hold every pass unfinished, and read again after its wait. */
  cstats?: { since?: string; after?: string | null; done?: boolean; unread?: Unread };
  /** Workflow runs: `through` = the newest run created read (the next read starts just behind it), set by a repo's first read of its newest 100; `live` = a newest read part-way (next page, newest created so far); `hist` = the 21-week walk behind that first read, part-way: the next page and when it began (runs created after it are news); `blocked` = when GitHub refused (no Actions access): tried again after UNREAD_LATER. */
  runs?: { through?: string; checked?: string; blocked?: string; hist?: { page: number; began: string }; live?: { page: number; top?: string } };
  /** What this repo's last baseline read of each part returned: "rows", "empty", or "refused: <text>". Kept in the place so a pass that reads
   *  nothing re-saves it unchanged, and the coverage row always says why a part has no rows (an empty window vs a refusal). */
  reads?: { prs?: string; commits?: string };
  /** The places a re-baseline started from: while its walk runs, a row created after its kind's place is news; one before it is history. */
  prior?: { prs?: string; commits?: string; releases?: string; deployments?: string };
};
const parseState = (c: string | null): State => { try { return c ? JSON.parse(c) : {}; } catch { return {}; } };
const baselined = (s: State) => !!(s.prs?.done && s.commits?.through && s.releases?.through && s.deployments?.through);
/** A PR page the walk kept for a later replay: rows of the pull-request window are missing (a commit hole is recorded in `commits`, not here). */
const prPageGap = (s: State) => !!(s.prs && Object.keys(s.prs.replay ?? {}).length);
const coverageName = (e: string) => e.toLowerCase();

/** How many times an item that can't be read is tried again before its place moves past it (it stays recorded either way). */
const UNREAD_TRIES = 3;
/** Past this many unread records a repo shortens the oldest ones' error text; it never drops a record, since that record is what gets an item read again. */
const UNREAD_KEEP = 200;
const UNREAD_SHORT = "unread (older diagnostic trimmed)";
/** Keep an unread item in the repo's place by its PR number (or page index), with when and why it couldn't be read whole. */
const remember = (into: Record<string, Unread>, key: string, error: string, o: { at: string; history?: boolean }) => {
  const prev = into[key];
  const tries = (prev?.tries ?? 0) + 1;
  delete into[key];
  // A live read stays live: once recorded as news, a later baseline re-record can't turn it into history.
  into[key] = { at: o.at, error: error.slice(0, 200), tries, history: prev?.history === false ? false : (o.history ?? true) };
  // Every record stays: a PR number is what gets it read again, and a page position is what replays its page, so evicting one would
  // skip that item for good — including one past its tries, which `retry()` brings back once UNREAD_LATER has passed. Only the oldest
  // records' long error text goes, so the scope stays small while every retry and its reason (trimmed) is still there.
  const keys = Object.keys(into);
  for (let i = 0; i < keys.length - UNREAD_KEEP; i++) {
    const old = keys[i]!;
    if (into[old]!.error !== UNREAD_SHORT) into[old] = { ...into[old]!, error: UNREAD_SHORT };
  }
  return tries;
};
/** How long a PR that stayed unread past its tries waits before it is tried again: never silently skipped for good. */
const UNREAD_LATER = 6 * 3_600_000;
/** An unread item still worth another read: a page position under its tries, a PR number each pass until its tries, then now and then. */
const retry = (u: Unread | undefined, now: number) => !u || (u.tries ?? 1) <= UNREAD_TRIES || now - Date.parse(u.at) >= UNREAD_LATER;

/** Connections under a PR node that its own row doesn't come from: a page error on one leaves that row whole. */
export const PR_SUBPAGE = new Set(["reviews", "timelineItems", "hc", "comments", "reviewThreads", "files"]);
/** What a page's GraphQL errors say about each item: the text, and whether the item's own fields survived it (an error under `reviews`, say, leaves the row whole). */
type ItemErrors = Map<number, { text: string; rowSafe: boolean; fields: string[] }>;

/** Whether every error names one item of its page (`nodes[i]`, or a retry's `p<i>` alias), so the page's other items are still usable. */
const namesEveryError = (errors: any): boolean => (Array.isArray(errors) ? errors : []).every((e) => {
  const path = Array.isArray(e?.path) ? e.path : [];
  return (path.includes("nodes") && Number.isInteger(path[path.indexOf("nodes") + 1])) || (path.length > 1 && /^p\d+$/.test(String(path[1])));
});

/**
 * One page's GraphQL errors, by node index (a walk page's `nodes[i]`) or by the retry query's `p<i>` alias, and those that name no item.
 * A batched query wraps each repository as `r<k>`: its `byRepo` map returns only that repository's items, so an error on `r0/p42`
 * never marks the other repository's readable same-numbered pull request.
 */
export const pageErrors = (errors: any, subpage: Set<string> = PR_SUBPAGE, aliased = false): { items: ItemErrors; byRepo: Map<string, ItemErrors>; rest: string[] } => {
  const items: ItemErrors = new Map();
  const byRepo = new Map<string, ItemErrors>();
  const rest: string[] = [];
  for (const e of Array.isArray(errors) ? errors : []) {
    const path = Array.isArray(e?.path) ? e.path : [];
    const text = `${e?.type ?? "ERROR"}: ${String(e?.message ?? "").slice(0, 160)}`;
    // A batched query's first path part is the repository alias (`r<k>`), then `p<i>` (a batch item); a retry's `p<i>` follows
    // `repository`. A walk page names it `nodes[i]` instead.
    const repo = /^r(\d+)$/.exec(String(path[0]))?.[1];
    const alias = aliased ? /^p(\d+)$/.exec(String(path[1]))?.[1] : undefined;
    const at = path.indexOf("nodes");
    const index = alias !== undefined ? Number(alias) : at >= 0 && Number.isInteger(path[at + 1]) ? (path[at + 1] as number) : undefined;
    if (index === undefined) { rest.push(text); continue; }
    const field = alias !== undefined ? path[2] : path[at + 2];
    const safe = subpage.has(String(field));
    const into = repo !== undefined ? byRepo.get(repo) ?? byRepo.set(repo, new Map()).get(repo)! : items;
    const cur = into.get(index);
    // Every error counts: one on a row field makes the item unsafe even when a sub-page error came first.
    into.set(index, { text: cur ? `${cur.text}; ${text}` : text, rowSafe: (cur?.rowSafe ?? true) && safe, fields: [...(cur?.fields ?? []), String(field ?? "")] });
  }
  return { items, byRepo, rest };
};

/** The coverage setting's entries (`org` or `owner/repo`), as the env carries them. */
export const parseCoverage = (raw: string | undefined): string[] => (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/**
 * The repos of `org` the warehouse covers: no entry for it (or an empty setting) means all of its repos (forks and archived ones apart); named `org/repo` entries only those.
 * `complete` is false when a named repo couldn't be read this time (a transient error): the caller then keeps every saved place instead of reading the gap as a removal.
 */
async function coveredRepos(gh: Gh, org: string, coverage: string[], deadline: number, log?: Pick<Logger, "info" | "warn">): Promise<{ repos: Repo[]; complete: boolean }> {
  let complete = true;
  const read = (path: string) => gh.request(org, "GET", path, undefined, { deadline });
  const mine = coverage.map(coverageName).filter((e) => e === org.toLowerCase() || e.startsWith(`${org.toLowerCase()}/`));
  const whole = !coverage.length || mine.includes(org.toLowerCase());
  const repos = new Map<string, Repo>();
  const add = (r: any, named = false) => {
    if (!r?.full_name || (r.archived && !named) || r.disabled) return; // archived repos are skipped in an owner-wide listing, covered when named
    const [owner, name] = String(r.full_name).split("/") as [string, string];
    if (owner && name && NAME.test(owner) && NAME.test(name)) repos.set(r.full_name.toLowerCase(), { full: r.full_name, owner, name, pushed: r.pushed_at ?? null, branch: r.default_branch ?? null });
  };
  if (whole) {
    const acct = await gh.account(org);
    const list = async (path: string, only?: (r: any) => boolean) => {
      let found = 0;
      for (let page = 1; page <= 30; page++) {
        const items: any[] = ((await read(`${path}&per_page=100&page=${page}`)) as any[] | undefined) ?? [];
        for (const r of Array.isArray(items) ? items : []) if (!r.fork && (!only || only(r))) { add(r); found++; }
        if (!Array.isArray(items) || items.length < 100) break;
      }
      return found;
    };
    if (!acct.user) await list(`/orgs/${org}/repos?type=all`);
    // /users/<login>/repos shows a user's public repos only, even to that user: the signed-in user's own account lists through /user/repos, any other user publicly.
    else if (!(await list(`/user/repos?affiliation=owner`, (r) => String(r.owner?.login).toLowerCase() === org.toLowerCase()))) await list(`/users/${org}/repos?type=owner`);
  }
  for (const e of mine) {
    if (e === org.toLowerCase() || repos.has(e)) continue;
    try { add(await read(`/repos/${e}`), true); } catch (err) {
      if (limited(err) || signInChanged(err)) throw err;
      if (!/failed \(404\)/.test(String(err))) complete = false;
      log?.warn({ repo: e, err: String(err).slice(0, 200) }, "src_github velocity: a covered repo can't be read");
    }
  }
  return { repos: [...repos.values()], complete };
}

type Opts = { coverage?: string[]; issuesSynced?: boolean; now?: number; log?: Pick<Logger, "info" | "warn">; deadline?: number; pass?: { total?: number; fetched?: number; finished?: boolean; /** Why the pass was cut, when it was. */ detail?: string; /** The pass ended on its time, not on a limit or an error: more is waiting. */ timedOut?: boolean } };

/**
 * One org's velocity pass. In order, each resumable from the repo's saved place: pull requests the issue sync saw change (a batched GraphQL
 * read of reviews, timeline, size and the head's checks), default-branch commits of repos that were pushed to, releases and deployments (hourly,
 * several repos per query), then the 365-day baseline walk of pull requests for repos still without one. Every write is an upsert keyed by GitHub's ids.
 */
export async function syncVelocity(store: SourceStore, gh: Gh, org: string, o: Opts = {}): Promise<number> {
  const now = o.now ?? Date.now();
  const deadline = o.deadline ?? Date.now() + BUDGET_MS;
  const log = o.log;
  let found;
  try { found = await coveredRepos(gh, org, o.coverage ?? [], deadline, log); } catch (err) {
    if (!limited(err)) throw err;
    if (o.pass) Object.assign(o.pass, { finished: false, detail: "the rate reserve ended this pass" });
    log?.info({ org }, "src_github velocity: the rate reserve held back the repo list; the pass resumes next time");
    return 0;
  }
  const { repos } = found;
  const issuesSynced = o.issuesSynced ?? true;
  const scopeOf = (r: Repo) => `velocity:${r.full.toLowerCase()}`;
  const known = await store.scopesByPrefix(`velocity:${org.toLowerCase()}/`);
  const covered = new Set(repos.map(scopeOf));
  // A repo that left the coverage drops its place and coverage row; its data rows stay.
  for (const scope of found.complete ? known.keys() : []) if (!covered.has(scope)) {
    await store.pool.query(`DELETE FROM src_github.scope WHERE scope = $1`, [scope]);
    await store.pool.query(`DELETE FROM src_github.coverage_repo WHERE lower(repo) = $1`, [scope.slice("velocity:".length)]);
  }
  const states = new Map(repos.map((r) => [r.full, parseState(known.get(scopeOf(r))?.cursor ?? null)]));
  // A saved place from before the last column was added: read the baseline window again (releases and deployments walk back from their saved place, so theirs start over too: the older rows land as baseline, never as news).
  // A rate-limit-bound pass saves its place after every page, so the longer window spreads over passes like any first read. The places before it are kept
  // (`prior`): a release, deployment or commit created after them while the re-read waits or runs is news, never permanently baseline.
  for (const r of repos) {
    const s = states.get(r.full)!;
    if (s.rev === READ_REV) continue;
    if (s.prs || s.commits || s.releases || s.deployments) {
      s.prior = {
        ...(s.prs?.live ?? s.prs?.began ? { prs: s.prs.live ?? s.prs.began } : {}),
        ...(s.commits?.through ? { commits: s.commits.through } : {}),
        ...(s.releases?.through ? { releases: s.releases.through } : {}),
        ...(s.deployments?.through ? { deployments: s.deployments.through } : {}),
      };
      delete s.prs; delete s.commits; delete s.releases; delete s.deployments;
    }
    s.rev = READ_REV;
  }
  // A repo with no PR place yet reads its baseline with the details in every PR read; one that has one walks back over its PRs for them.
  for (const r of repos) {
    const s = states.get(r.full)!;
    s.x ??= { from: iso(now - BASELINE_DAYS * DAY), ...(s.prs ? {} : { done: true }) };
  }
  // A saved baseline part can say it is complete with none of its rows written: an older walk read a page that answered the repository but no
  // connection as the end of the window (wallet-playground's PRs, bor-ghsa's commits), and a `done` place never re-enters the walk by itself.
  // Each is reopened once, as a replay of its window's start that is due now, so the fixed walk reads it for real instead of the place standing
  // until something else makes it due. A repo with nothing in the warehouse is reopened once too, then stamped and left alone.
  // Which covered repos already have a row in each baseline part: one pair of queries for the org, so the silent-done reopens below (and the
  // read outcome a pass records) never need a per-repo check and can't be fooled by a pass that ran the audit before.
  const prsHaveRows = new Set<string>();
  const commitsHaveRows = new Set<string>();
  {
    const names = repos.map((r) => r.full.toLowerCase());
    if (names.length) {
      const hasRows = async (table: string) => new Set(((await store.pool.query(`SELECT DISTINCT lower(repo) AS repo FROM src_github.${table} WHERE lower(repo) = ANY($1)`, [names])).rows as any[]).map((x) => String(x.repo).toLowerCase()));
      for (const n of await hasRows("pr_stat")) prsHaveRows.add(n);
      for (const n of await hasRows("repo_commit")) commitsHaveRows.add(n);
    }
  }
  {
    // The two parts are judged separately: a PR baseline kept for replay must not stop the commits part from being checked (and stamped).
    // Individual unread items are not a reason to skip the reopen: they clear on a later pass, after `save` has already stamped this place
    // with `WALK_REV`, so the missing PRs would never be re-read. The retry runs first; the replay then lands the rest of the window.
    const maybePrs = (s: State) => !!s.prs?.done && !Object.keys(s.prs.replay ?? {}).length;
    // A repo still in its first walk is not this shape: section 2 fills its commits, and an empty table then just means the read is ahead.
    const maybeCommits = (s: State) => baselined(s) && !!s.commits?.through && !s.commits.unread?.["page:start"];
    const stale = repos.filter((r) => {
      const s = states.get(r.full)!;
      // Only a place an older walk wrote can be in this shape: a repo read by this walk is stamped at save and left alone.
      return (s.walkRev ?? 0) < WALK_REV && (maybePrs(s) || maybeCommits(s));
    });
    if (stale.length) {
      for (const r of stale) {
        const s = states.get(r.full)!;
        const name = r.full.toLowerCase();
        // The place stays done and baselined while the replay is owed: this is a re-read of a window already counted, not a new baseline that
        // should drop the repo out of `fetched`. `prPageGap` keeps the repo visibly incomplete until the replay lands its rows.
        // A `done` PR window with no `pr_stat` rows is the silent-done shape, whatever its commits: a repo with none either may genuinely
        // have no PRs, and the one extra page it reads is spent once because the place is stamped below.
        if (maybePrs(s) && !prsHaveRows.has(name)) {
          (s.prs!.replay ??= {})["page:start"] = { after: null, at: iso(now - UNREAD_LATER), history: true };
        }
        // A window whose commits table is empty is the other shape: a real read of a window with commits always writes rows. The existing
        // hole path reopens it: it clears `through` and reads the window from its own start.
        if (maybeCommits(s) && !commitsHaveRows.has(name)) {
          // The news boundary is the saved place's own last-known push, never the window's start (which would make a year of commits look
          // new to `source_new`) and never a fresh timestamp (which would hide a commit pushed since the false baseline as history). An
          // existing `began` is the walk's original boundary and is kept.
          s.commits!.began ??= s.commits!.pushed ?? iso(now);
          s.commits!.holeSince = s.commits!.through;
          (s.commits!.unread ??= {})["page:start"] = { at: iso(now - UNREAD_LATER), error: "the baseline completed without its commits; the window is read again", tries: UNREAD_TRIES + 1 };
        }
        s.walkRev = WALK_REV;
      }
    }
  }
  // `done` with no rows and no `empty` proof is not a settled read: an older walk (or a replay spent on a failed read) marked it complete
  // without ever landing a row. Such a place gets a targeted reopen, bounded and spaced, so a repo with an unreadable window is retried a few
  // times and then left with its `refused:` verdict. A place a fixed read proved empty carries `empty` and is never reopened. The reopen is
  // added with its wait already passed, so owed-first reads it this pass rather than parking it for another.
  for (const r of repos) {
    const s = states.get(r.full)!;
    if ((s.walkRev ?? 0) < WALK_REV) continue; // the one-time reopen above already owns this place
    const name = r.full.toLowerCase();
    // A counter from before the reopen was counted at its read (see PR_REOPEN_REV) was incremented where it was queued, so it may count
    // replays that were never read: the place can sit at MAX_REOPENS with no read behind it. It is reset once; from here on only a read spends one.
    if ((s.prsReopenRev ?? 0) < PR_REOPEN_REV) {
      if (s.prs) { delete s.prs.reopens; delete s.prs.auditAt; }
      s.prsReopenRev = PR_REOPEN_REV; // on the place, so a pass that reads nothing still keeps the accounting correct
    }
    // An `empty` proof needs a verdict that actually read the window behind it. The walk that stamped wallet-playground's predates `prs_read`
    // and wrote `empty` for a page GitHub answered with no connection; and a retry of one unread PR records `refused: ...` without reading the
    // window at all. Only "empty" (the window read whole, none in it) or "rows" (it landed some) proves it; anything else is reopened.
    const prProven = !!s.prs?.empty && /^(empty|rows):/.test(s.reads?.prs ?? "");
    // A `done` window with no rows and no verdict this version ever recorded has never been read from its start. Any replay entry it carries
    // is then a reopen queued for a read that never happened, not a page a failed read kept (that one would have written `prs_read`): it must
    // not sit out its own wait, or a place could block the reopen and return early on `done && !due.length` for as long as its `at` looked new.
    const neverRead = !prsHaveRows.has(name) && !s.reads?.prs && !prProven;
    const queued = Object.keys(s.prs?.replay ?? {}).length > 0;
    const mayReopen = !!s.prs?.done && !prProven && !prsHaveRows.has(name) && (s.prs.reopens ?? 0) < MAX_REOPENS;
    // A queued replay is a read already owed: it is due (or read) on its own, and the spacing below is only for a window with nothing queued.
    // A never-read window's queued replay is not a page a failed read kept (that one writes `prs_read`), so it must not sit out a wait either.
    const owedNow = queued ? neverRead && !!s.prs!.replay!["page:start"] : now - Date.parse(s.prs?.auditAt ?? "1970-01-01T00:00:00Z") >= REOPEN_EVERY;
    if (mayReopen && owedNow) {
      s.prs!.auditAt = iso(now);
      // An unproven `empty` goes with the reopen: the read that follows earns its own verdict, and a replay that stops mid-window can't leave
      // the old proof standing in place of one it never checked.
      if (!prProven) delete s.prs!.empty;
      // Counted when a read spends it, not here: a pass that ends before the walk (or a replay merged onto one already waiting) would
      // otherwise spend the bounded counter on a read that never happened.
      (s.prs!.replay ??= {})["page:start"] = { after: null, at: iso(now - UNREAD_LATER), history: true, reopen: true };
    }
    // The commit window's `empty` needs the same proof behind it: an unrecorded or refused one came from the walk that read a missing history
    // connection as the end of the window (bor-ghsa), or from a retry that never read the window.
    const commitsProven = !!s.commits?.empty && /^(empty|rows):/.test(s.reads?.commits ?? "");
    const commitReset = baselined(s) && !!s.commits?.through && !commitsProven && !s.commits.unread?.["page:start"] && !commitsHaveRows.has(name) && (s.commits.reopens ?? 0) < MAX_REOPENS;
    if (commitReset && now - Date.parse(s.commits!.auditAt ?? "1970-01-01T00:00:00Z") >= REOPEN_EVERY) {
      // The reopen is counted where it is spent (the read that consumes the hole), not here: counting both places spent a bounded reopen twice
      // and, worse, left `reopens` frozen at 1 whenever the hole it queued was refused again, so the window was retried every six hours forever.
      s.commits!.auditAt = iso(now);
      s.commits!.began ??= s.commits!.pushed ?? iso(now);
      s.commits!.holeSince = s.commits!.through;
      if (!commitsProven) delete s.commits!.empty; // an unrecorded proof goes with the reopen; this read records its own
      (s.commits!.unread ??= {})["page:start"] = { at: iso(now - UNREAD_LATER), error: "the baseline completed empty; the window is read again", tries: UNREAD_TRIES + 1 };
    }
  }
  let written = 0;
  const put = async (table: Table, row: Row, baseline: boolean) => void ((await store.upsert(table, row, { baseline })) !== "same" && written++);
  /**
   * What this pass's baseline reads of each repo returned, kept on the repo's coverage row: a short verdict the detector and an operator can
   * join, so "no rows" is never ambiguous between a genuinely empty window, a refused one (with its error), and one never read.
   * "empty": the window was read whole and holds none of this part. "rows": it landed some. "refused": GitHub refused the read (its text is kept).
   * "not-reached": the pass ended before the repo's read (a budget cut), so nothing about the window was learned.
   */
  const note = (r: Repo, part: "prs" | "commits", verdict: string) => {
    const s = states.get(r.full)!;
    if ((s.reads?.[part] ?? null) === verdict.slice(0, 160)) return;
    (s.reads ??= {})[part] = verdict.slice(0, 160);
  };
  const refusedText = (err: unknown) => `refused: ${String((err as { message?: string })?.message ?? err).slice(0, 140)}`;
  /**
   * Whether a re-read row is history: a first read's, unless a re-baseline is running and the row was created after that kind's saved place
   * (a release, deployment or commit that happened while the re-read waited is news, and stays visible to `source_new`).
   */
  const history = (r: Repo, kind: "prs" | "commits" | "releases" | "deployments", createdAt: string | null | undefined, first: boolean) => {
    const s = states.get(r.full)!;
    const prior = s.prior?.[kind];
    const after = !!prior && !!createdAt && Date.parse(createdAt) > Date.parse(prior);
    // A kind whose first read was refused is still being baselined, so what a later walk of that window writes is history — unless a
    // re-baseline's prior place says the row happened during the gap: that one is news.
    if (kind !== "prs" && (s[kind] as { fresh?: boolean } | undefined)?.fresh) return !after;
    return first && !after;
  };
  /** Remembers that the pass ran out of time (not of a limit or a sign-in) when it did: the caller then runs the next pass at once. */
  let timedOut = false;
  /** Set when another account signed in: the walks still running stop at their next page, so none reads under the new account for the old one's pass. */
  let aborted = false;
  const over = () => aborted || (timedOut ||= Date.now() >= deadline);
  const each = <T>(items: T[], fn: (item: T) => Promise<boolean | void>) => eachRepo(items, fn, (err) => { if (signInChanged(err)) aborted = true; });
  let cut = false;
  /** The first path to cut this pass names itself here, so the row says why it is not finished without the logs. */
  let cutWhy: string | null = null;
  const cutPass = (why: string) => { cut = true; cutWhy ??= why; };
  const budgetCut = () => cutPass("the pass hit its time budget");
  const overCut = () => (aborted ? cutPass("the GitHub sign-in changed and this pass stopped") : budgetCut());
  // A named repo the discovery couldn't read is unread work: the pass must not report itself finished over the repos it did read.
  if (!found.complete) cutPass("a named repo could not be read when the pass listed its coverage");
  /** Pull requests the issue queue left due this pass (a request-level refusal still standing at a batch of one): the baseline walk
   *  must not read them again in the same pass, or a second refusal would cut the pass after the first already deferred them. */
  const refusedThisPass = new Set<string>();
  /** Repos a read this pass got GitHub's "no such repository" for: kept and marked missing until a read of them succeeds again. */
  const gone = new Set<string>();
  /** Repos a GraphQL read answered this pass (its data, even if one item was refused): what clears a repo's missing marker. */
  const answered = new Set<string>();
  /** A GraphQL read where an error on one repo or item leaves the rest of the answer usable (that item's data is null: skipped). */
  // `strict`: a read of one repo whose error would look like an empty answer (a null history or page) fails instead, so its place isn't saved past it.
  // `items`: a page whose errors name single nodes (`nodes[i]`, a field the sign-in can't read on one PR) is still usable: the page's other items land and the caller records each errored node.
  const gql = async (query: string, strict = false, items = false): Promise<any> => {
    if (aborted) throw new GitHubSignInChanged("the GitHub sign-in changed during the pass");
    const res = await gh.request(org, "POST", "/graphql", { query }, { deadline, partial: true });
    if (Array.isArray(res?.errors) && res.errors.length) {
      const error = JSON.stringify(res.errors[0]).slice(0, 300);
      if (strict && !(items && namesEveryError(res.errors))) throw new Error(`GitHub answered with errors: ${error}`);
      log?.warn({ org, error }, "src_github velocity: GitHub answered with errors");
    }
    return res;
  };
  /**
   * A page that answered its repository but no `pullRequests` connection read nothing: an answer that reads like an empty window must not
   * be taken as one (that marked a baseline done with no PR rows). Thrown into the page-failure path, it is recorded against its position,
   * retried, and replayed after its tries — never silently skipped, and never counted as a read page.
   */
  const failPage = (errors: any): never => {
    const rest = pageErrors(errors).rest.join("; ");
    throw new Error(`a pull request page came back without a pullRequests connection${rest ? `: ${rest}` : ""}`);
  };
  /** The rest of a pull request's reviews, timeline events, comments, threads, files and head check contexts when GitHub paged them (each read gives 100; 20 threads). `types`: the timeline kinds the first page asked for (a cursor only pages the query that made it). */
  const complete = async (r: Repo, n: any, types = ITEM_TYPES, backfill = false) => {
    const head = (conn: any) => conn?.pageInfo?.hasNextPage;
    const more = async (conn: any, select: (after: string) => string, pick: (repo: any) => any, maxPages = 20) => {
      for (let pages = 0; head(conn) && pages < maxPages; pages++) {
        if (backfill && over()) throw timeUp();
        const next = pick((await gql(`query{ repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ ${select(JSON.stringify(conn.pageInfo.endCursor))} } rateLimit{cost remaining} }`, true)).data?.repository);
        if (!next) throw new Error("a pull request page was refused");
        conn.nodes.push(...(next.nodes ?? []));
        conn.pageInfo = next.pageInfo;
      }
    };
    const pr = (n2: any, conn: string, args: string, nodes: string) => `pullRequest(number:${Number(n2.number)}){ ${conn}(${args}){${PAGE} nodes{${nodes}}} }`;
    await more(n.reviews, (a) => pr(n, "reviews", `first:100, after:${a}`, REVIEW), (repo) => repo?.pullRequest?.reviews);
    await more(n.timelineItems, (a) => pr(n, "timelineItems", `first:100, after:${a}, ${types}`, TIMELINE), (repo) => repo?.pullRequest?.timelineItems);
    await more(n.comments, (a) => pr(n, "comments", `first:100, after:${a}`, COMMENT), (repo) => repo?.pullRequest?.comments);
    await more(n.reviewThreads, (a) => pr(n, "reviewThreads", `first:20, after:${a}`, THREAD), (repo) => repo?.pullRequest?.reviewThreads, 100);
    // GitHub lists at most 3,000 files of a PR: 30 pages. A PR with more shows fewer file rows than pr_stats.changed_files.
    await more(n.files, (a) => pr(n, "files", `first:100, after:${a}`, FILE), (repo) => repo?.pullRequest?.files, 30);
    // The head the first page was read at, by its oid: a push between pages must not mix another commit's checks in.
    const oid = n.hc?.nodes?.[0]?.commit?.oid;
    await more(n.hc?.nodes?.[0]?.commit?.statusCheckRollup?.contexts, (a) => `object(oid:${JSON.stringify(oid)}){ ... on Commit{ statusCheckRollup{ contexts(first:100, after:${a}){${PAGE} nodes{${CONTEXT}}} } } }`, (repo) => repo?.object?.statusCheckRollup?.contexts);
  };

  const save = async (r: Repo) => {
    const s = states.get(r.full)!;
    s.walkRev = WALK_REV;
    // A repo GitHub answered "no such repository" for is not baselined until a read of it answers again: the kept cursors still say
    // the window was read, but monitoring must see the gap rather than a repo counted as fetched.
    const base = baselined(s) && !s.goneTries;
    if (s.prior && base && !cut) delete s.prior; // the re-baseline finished: what comes next is a plain read of its place
    await store.saveScope(scopeOf(r), JSON.stringify(s), base);
    await put(COVERAGE, {
      repo: r.full, default_branch: r.branch, pushed_at: r.pushed, prs_from: s.prs?.from ?? null, prs_done: !!s.prs?.done, commits_through: s.commits?.through ?? null,
      releases_through: s.releases?.through ?? null, deployments_through: s.deployments?.through ?? null, baselined: base,
      details_done: !!s.x?.done && !!s.prs?.done && !prPageGap(s) && !Object.keys(s.x.unread ?? {}).length && !Object.keys(s.prs.unread ?? {}).length, runs_through: s.runs?.through ?? null,
      prs_read: s.reads?.prs ?? null, commits_read: s.reads?.commits ?? null,
    }, false);
  };
  /**
   * A pull request's rows into the store; one that doesn't map, or whose pages GitHub refused, is written as far as it was read and recorded, never failing the rest.
   * "skipped": the item itself doesn't map; "partial": its later pages couldn't be read, so what the first page gave is written (unless `keepDue`) and the place keeps the error.
   */
  /**
   * The tables a refused sub-page owns: its rows aren't written from this read (they would overwrite a stored one with nulls), and the
   * rest of the PR's rows are. An error under `reviews`, `timelineItems` or `hc` narrows to that table; a field inside one of those items
   * (`author` of a review, `commit` of a check) narrows the same way; anything else is the PR's own row.
   */
  const refusedTables = (fields: string[]): Set<Table> => {
    const tables = new Set<Table>();
    for (const field of fields) {
      if (field === "reviews") tables.add(PR_REVIEW);
      else if (field === "timelineItems") tables.add(PR_EVENT);
      else if (field === "hc") tables.add(CI_CHECK);
      else if (field === "comments") tables.add(PR_COMMENT);
      else if (field === "reviewThreads") { tables.add(PR_THREAD); tables.add(PR_COMMENT); } // thread comments are comment rows
      else if (field === "files") tables.add(PR_FILE);
      else if (["author", "commit", "submittedAt", "state", "id"].includes(field)) tables.add(PR_REVIEW);
      else if (["actor", "createdAt", "requestedReviewer", "__typename"].includes(field)) tables.add(PR_EVENT);
      else if (["statusCheckRollup", "contexts", "nodes", "checkSuite", "status", "conclusion"].includes(field)) tables.add(CI_CHECK);
      else tables.add(PR_STAT);
    }
    return tables;
  };
  const writePr = async (r: Repo, n: any, baseline: boolean, o: { record?: (key: string, error: string, history?: boolean) => void; keepDue?: boolean; skip?: Set<Table>; rows?: (repo: string, n: any) => Out[]; types?: string; backfill?: boolean } = {}): Promise<"ok" | "skipped" | "partial"> => {
    const { record, keepDue, skip } = o;
    const rowsOf = o.rows ?? prRows;
    let rows: Out[];
    const key = String(n?.number ?? "unknown");
    // A row read from a node whose own fields GitHub refused would overwrite the stored one with nulls: record it, write nothing, and retry it.
    try { rows = rowsOf(r.full, n); } catch (err) {
      log?.warn({ repo: r.full, number: n?.number, err: String(err).slice(0, 200) }, "src_github velocity: a pull request was skipped");
      record?.(key, String(err), baseline);
      return "skipped";
    }
    try { await complete(r, n, o.types, o.backfill); } catch (err) {
      if (limited(err) || signInChanged(err)) throw err;
      log?.warn({ repo: r.full, number: n?.number, err: String(err).slice(0, 200) }, "src_github velocity: a pull request's later pages couldn't be read; what the first page gave is written and the rest recorded");
      record?.(key, String(err), baseline);
      // A queue read leaves the row due (its stored `source_updated_at` stays older than the issue's), so the next pass reads it again; a baseline row is written now.
      // What the first page gave is written, but never a refused sub-page's rows (they would overwrite the stored ones with nulls).
      if (!keepDue) for (const x of rows) if (!skip?.has(x.table)) await put(x.table, x.row, baseline);
      return "partial";
    }
    rows = rowsOf(r.full, n); // again, now with every page
    if (!skip?.has(PR_FILE)) await previousPaths(r, n, rows, o.backfill);
    // A sub-page GitHub refused keeps its stored rows: only the tables this read could fill for the refused field are skipped.
    for (const x of rows) if (!skip?.has(x.table)) await put(x.table, x.row, baseline);
    // Comments and threads likewise: one deleted on GitHub no longer comes back, so it goes.
    if (!skip?.has(PR_COMMENT) && !skip?.has(PR_THREAD) && n.comments && n.reviewThreads) {
      const ids = (table: Table, col: string) => rows.filter((x) => x.table === table).map((x) => x.row[col]);
      await store.pool.query(`DELETE FROM src_github.pr_comment WHERE repo = $1 AND pr_number = $2 AND NOT (comment_id = ANY($3::text[]))`, [r.full, n.number, ids(PR_COMMENT, "comment_id")]);
      await store.pool.query(`DELETE FROM src_github.pr_thread WHERE repo = $1 AND pr_number = $2 AND NOT (thread_id = ANY($3::text[]))`, [r.full, n.number, ids(PR_THREAD, "thread_id")]);
    }
    // The files are what was just read whole: a path no longer in the PR goes (an empty list included).
    if (!skip?.has(PR_FILE) && n.files) {
      await store.pool.query(`DELETE FROM src_github.pr_file WHERE repo = $1 AND pr_number = $2 AND NOT (path = ANY($3::text[]))`, [r.full, n.number, rows.filter((x) => x.table === PR_FILE).map((x) => x.row.path)]);
    }
    return "ok";
  };
  /** GraphQL's changed files have no old path: a PR with a rename reads its files again over REST for `previous_filename` (null where that fails: a renamed row without one is the gap). */
  const previousPaths = async (r: Repo, n: any, rows: Out[], backfill = false) => {
    const renamed = rows.filter((x) => x.table === PR_FILE && x.row.status === "renamed");
    if (!renamed.length) return;
    const before = new Map<string, string>();
    try {
      for (let page = 1; page <= 30 && before.size < renamed.length; page++) {
        if (backfill && over()) throw timeUp();
        const files = await gh.request(org, "GET", `/repos/${r.full}/pulls/${Number(n.number)}/files?per_page=100&page=${page}`, undefined, { deadline });
        for (const f of Array.isArray(files) ? files : []) if (f?.previous_filename) before.set(f.filename, f.previous_filename);
        if (!Array.isArray(files) || files.length < 100) break;
      }
    } catch (err) {
      if (limited(err) || signInChanged(err)) throw err;
      log?.warn({ repo: r.full, number: n.number, err: String(err).slice(0, 200) }, "src_github velocity: a renamed file's old path couldn't be read");
    }
    for (const x of renamed) x.row.previous_path = before.get(String(x.row.path)) ?? null;
  };

  const historyQuery = (r: Repo, since: string, after: string | null, size = COMMIT_PAGE) => `query{ repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ defaultBranchRef{ target{ ... on Commit{
      history(first:${size}, since:${JSON.stringify(since)}${after ? `, after:${JSON.stringify(after)}` : ""}){ pageInfo{hasNextPage endCursor}
        nodes{ oid message messageHeadline authoredDate committedDate additions deletions changedFilesIfAvailable author{ email user{login} } associatedPullRequests(first:1){nodes{number}} } } } } } } rateLimit{cost remaining} }`;
  const prxPage = (r: Repo, after?: string | null) => `query{ repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ pullRequests(first:${WALK_PAGE}, orderBy:{field:UPDATED_AT, direction:DESC}${after ? `, after:${JSON.stringify(after)}` : ""}){
    pageInfo{hasNextPage endCursor} nodes{...PRX} } } rateLimit{cost remaining} } ${PRX_FRAGMENT}`;
  const prPage = (r: Repo, after?: string | null, size: number = WALK_PAGE) => `query{ repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ pullRequests(first:${size}, orderBy:{field:UPDATED_AT, direction:DESC}${after ? `, after:${JSON.stringify(after)}` : ""}){
    pageInfo{hasNextPage endCursor} nodes{...PR} } } rateLimit{cost remaining} } ${PR_FRAGMENT}`;

  /** A finished PR window with a read the walk can do on this pass: a replay due, or a numbered item to retry. A window still being
   *  walked first-time is not this (it is a pass's normal work, not a failure waiting on a pass), so a fresh install changes nothing; nor
   *  is a page marker waiting out its own replay, which the walk can't retry before that replay is due. */
  const owedPrs = (r: Repo) => {
    const w = states.get(r.full)!.prs;
    if (!w?.done) return false;
    if (Object.values(w.replay ?? {}).some((v) => now - Date.parse(v.at) >= UNREAD_LATER)) return true;
    return Object.entries(w.unread ?? {}).some(([k, u]) => /^\d+$/.test(k) && retry(u, now));
  };
  /** A commit window whose own start page is a recorded hole and whose wait has passed: section 2 would read it, but only if a pass reaches
   *  section 2 with budget left, which the frozen-row passes did not. The same owed-first rule applies, or the hole is never filled. */
  const owedCommits = (r: Repo) => {
    const c = states.get(r.full)!.commits;
    const hole = c?.unread?.["page:start"];
    if (hole && now - Date.parse(hole.at) >= UNREAD_LATER) return true;
    // A hole replay that a budget cut left part-way: `page:start` is gone (reopening cleared it) and `through` with it, but `since`/`after`
    // carry the place it reached. Section 2 would resume it, but only if a pass reaches section 2 with budget left, which is exactly what
    // starved the hole; the same owed-first rule must keep it eligible until it completes.
    return !!c && !c.through && !!c.since;
  };
  const owed = (r: Repo) => owedPrs(r) || owedCommits(r);

  /** One repo's baseline PR walk: its pull requests, most recently updated first, back 365 days. */
  const walkBaseline = async (list: Repo[]) => {
    await each(list, async (r) => {
      const s = states.get(r.full)!;
      const walk = (s.prs ??= { from: iso(now - BASELINE_DAYS * DAY), began: iso(now) });
      /** This walk's outcome, for the coverage row: rows landed, or a window read whole with a real connection and none to land (empty). */
      let landed = false;
      /** How many real PR nodes the first page of this read carried, whether or not each row wrote: a page with a refused node is not an
       *  empty window, and its PR is still recorded for a retry, never reported as one the window doesn't have. */
      let sawPr = false;
      /** The pass ran out of time mid-walk (a later page), rather than GitHub refusing one: the coverage row says "in progress", not "refused". */
      let unfinished = false;
      /** An item this walk couldn't read whole is kept in the repo's place (never silently skipped), and the walk goes on. */
      const record = (key: string, error: string, history = true) => remember((walk.unread ??= {}), key, error, { at: iso(now), history });
      /** A retried item that is still unread keeps its first attempt's time: a change since that read must still land as news when the issue
       *  queue reads it later in this pass, not be written as history against this retry's later timestamp. */
      const recordKept = (key: string, error: string, history?: boolean) => {
        const prev = walk.unread?.[key];
        remember((walk.unread ??= {}), key, error, { at: prev?.at ?? iso(now), history: history ?? prev?.history ?? true });
      };
      // A PR recorded unread is read again on the next pass, whether the walk finished or not: a failure on one item mustn't lose it.
      // A PR this pass's issue queue already refused is left due for the next pass: retrying it here would spend the same failing read
      // again, and the retry would only record the same refusal.
      const again = Object.entries(walk.unread ?? {}).filter(([k, u]) => /^\d+$/.test(k) && retry(u, now) && !refusedThisPass.has(`${r.full.toLowerCase()}|${k}`)).slice(0, WALK_PAGE);
      if (again.length && !over()) {
        try {
          const body = again.map(([k], i) => `p${i}: pullRequest(number:${Number(k)}){...PR}`).join(" ");
          const one = await gql(`query{ repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ ${body} } rateLimit{cost remaining} } ${PR_FRAGMENT}`, true, true);
          if (one.data?.repository) answered.add(r.full);
          const page = pageErrors(one.errors, PR_SUBPAGE, true);
          for (const [i, [k]] of again.entries()) {
            const n = one.data?.repository?.[`p${i}`];
            const err = page.items.get(i);
            if (!n) { recordKept(k, err?.text ?? "no content"); continue; }
            // A field the row itself is made from came back refused: writing it would null the stored one, so it is only recorded.
            if (err && !err.rowSafe) { recordKept(k, err.text); continue; }
            // The kind of the first read decides: a retried baseline PR lands as history, a live one stays news — unless it moved after
            // the baseline's attempt, which is a change since and belongs to `source_new`.
            const mark = walk.unread?.[k];
            const historical = mark?.history !== false && !(mark?.at && n.updatedAt && Date.parse(n.updatedAt) > Date.parse(mark.at));
            const outcome = await writePr(r, n, history(r, "prs", n.updatedAt, historical), { record: recordKept, skip: err ? refusedTables(err.fields) : undefined });
            if (outcome === "ok" && !err) { delete walk.unread![k]; note(r, "prs", "rows: a retried PR landed"); } // read whole now; a later page that failed is recorded by writePr
            else if (err) recordKept(k, err.text);
          }
          if (again.length) await save(r);
        } catch (err) {
          if (limited(err) || signInChanged(err)) throw err;
          note(r, "prs", refusedText(err));
          log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: a recorded pull request couldn't be read again");
          // A refusal of this one read is recorded and left for a later pass, like the issue queue's own: the item stays due and the pass
          // still finishes, so a persistent refusal can't hold every pass unfinished (and finished-pass monitoring keeps its coverage).
          for (const [k] of again) recordKept(k, String(err).slice(0, 200));
        }
      }
      // A page an earlier pass walked past with an item it couldn't read is read again once its wait has passed (a no-op replay for
      // the items that already landed), before the walk moves on. Each skipped page keeps its own wait.
      // The live window starts at the baseline's own start: its newest-updated page overlaps what the walk read, where a body written
      // during the walk can't turn that row into news. So a replay only has to reach back far enough to read a skipped page again.
      const due = walk.done ? Object.entries(walk.replay ?? {}).filter(([, v]) => now - Date.parse(v.at) >= UNREAD_LATER) : [];
      if (walk.done && !due.length) return;
      const replaying = walk.done === true;
      // The page whose replay this is: it is the entry cleared when the replay reads through to the end, wherever that ends.
      const replayKey = replaying ? due[0]![0] : undefined;
      if (walk.done) { walk.done = false; walk.after = due[0]![1].after; }
      // Whether this read covers the window from its own start: only then does landing nothing prove the window is empty (a part-read or a
      // mid-window replay says nothing about the pages before it).
      const fromStart = (walk.after ?? null) === null;
      /** A replay cut short keeps the page this read reached, so a later pass resumes there instead of rereading from the window's start. */
      const resumeReplay = () => {
        if (replaying && replayKey && walk.replay?.[replayKey]) walk.replay![replayKey] = { ...walk.replay![replayKey]!, after: walk.after ?? null };
      };
      /** Why the walk stopped short of done, for the coverage verdict. "refused" is for a page or item this pass actually failed to read and
       *  kept (a replay, or a recorded retry with GitHub's own text); a walk that only stopped between clean pages is in progress. */
      const stopped = () => {
        if (Object.keys(walk.replay ?? {}).length) {
          delete walk.empty;
          note(r, "prs", "refused: the window is not whole; a page is kept for its replay");
          return;
        }
        const bad = Object.entries(walk.unread ?? {}).find(([, u]) => !!u?.error);
        delete walk.empty;
        if (bad) note(r, "prs", `refused: ${String(bad[1]!.error).slice(0, 120)}; recorded and retried next pass`);
        else note(r, "prs", "in progress: the walk stopped before it finished; the next pass resumes it");
      };
      while (!walk.done) {
        if (over()) {
          overCut();
          // A replay keeps the page it reached, so a window longer than a pass's budget still finishes over several passes instead of
          // restarting at its first page each time. The walk is marked done again (the baseline stays complete between passes).
          resumeReplay();
          if (replaying) walk.done = true;
          unfinished = true;
          await save(r);
          break;
        }
        // A targeted reopen is counted by the read that spends it, never when it was queued: a pass that ends before the walk (or a replay
        // merged onto one already waiting) would otherwise spend one of MAX_REOPENS on a read that never happened, and a place could reach the
        // limit with no read of its window behind it. Once the limit is truly spent (every one of them a read) the place is left with its verdict.
        const opened = replaying && replayKey ? walk.replay?.[replayKey] : undefined;
        if (opened?.reopen && (walk.reopens ?? 0) >= MAX_REOPENS) {
          delete walk.replay![replayKey!];
          if (!Object.keys(walk.replay!).length) delete walk.replay;
          delete walk.empty;
          // The place is left through: `done` keeps the baseline (a refused window is not a new baseline to re-count), and the verdict keeps
          // the gap visible. Only the replay is dropped, so the next pass doesn't read it again.
          walk.done = true;
          delete walk.after;
          note(r, "prs", "refused: the window is still unread after its reopens; left with that verdict");
          await save(r);
          break;
        }
        // A page GitHub refuses whole (its edge answers an error that names no item) is read in smaller pages, down to WALK_PAGE_MIN,
        // before it is counted as a failed page: the heavy read is the likeliest to be refused, and splitting it lands rows instead of
        // replaying a page that will never read. A replay keeps its own size, so a page skipped before the split shrinks on its replay.
        const entry = replaying && replayKey ? walk.replay?.[replayKey] : undefined;
        const size = Math.max(WALK_PAGE_MIN, Math.min(entry?.size ?? walk.size ?? WALK_PAGE, WALK_PAGE));
        let res;
        try {
          res = await gql(prPage(r, walk.after, size), true, true);
          // A page that answered the repository but no `pullRequests` connection read nothing: an answer that reads like an empty window
          // must not be taken as one (that marked a baseline done with no PR rows: wallet-playground's shape). Thrown here, it takes the
          // page-failure path below: counted against this page, recorded, replayed after its tries, and never reported as a read window.
          if (!res.data?.repository?.pullRequests) failPage(res.errors);
          // The page actually read, so a targeted reopen it spends is counted now — after the read, never before it: a rate limit or a
          // sign-in change throws above with the reopen still owed, and the replay keeps its `done` baseline for the next pass to resume as
          // the replay it is (never as a first baseline, which would write a change since the walk's start as history).
          if (opened?.reopen) {
            walk.reopens = (walk.reopens ?? 0) + 1;
            walk.auditAt = iso(now);
            delete opened.reopen; // this read is the one it counted; a cut replay keeps its page and can't spend it again
          }
        } catch (err) {
          if (limited(err) || signInChanged(err)) {
            // A replay stopped before its page read keeps its `done` baseline: the reopen is still owed, so the next pass must resume the
            // replay (a row updated since the walk's start would land as news), not start a first walk and write it as history. Its saved
            // place is the page this read reached: left at the start, a page that keeps being rate-limited would be preceded by its first
            // page forever, and the rest of the window would never be read.
            if (replaying) { resumeReplay(); walk.done = true; }
            throw err;
          }
          note(r, "prs", refusedText(err));
          log?.warn({ repo: r.full, after: walk.after, err: String(err).slice(0, 200) }, "src_github velocity: a pull request page failed");
          // A page-level error names no item, so nothing on it can be skipped and the saved cursor would be retried identically on every
          // pass — the walk never advances or finishes. A cursor GitHub rejects (`INVALID_CURSOR_ARGUMENTS`: the PR it pointed at moved,
          // or the page is gone) is dropped at once; any other page refusal is counted against this page and, after its tries, dropped
          // the same way, so a page that never reads can't park a repo forever either. The window is then read from its start once, and
          // a restart that also fails ends the pass unfinished with the cursor cleared, never on the dead one.
          // The page's position (a cursor, or the window's start) is its record key: it counts its tries and is what a replay reads from.
          const key = `page:${walk.after ?? "start"}`;
          // A page GitHub refused because it was too heavy is retried in smaller reads before it counts as a failed page: a refusal that
          // names no item would otherwise replay the same heavy read forever, and its PRs never land. Splitting does not spend a try.
          if (!rejectedCursor(err) && heavyPage(err) && size > WALK_PAGE_MIN) {
            const next = Math.max(WALK_PAGE_MIN, Math.floor(size / 2));
            log?.warn({ repo: r.full, after: walk.after, size, next, err: String(err).slice(0, 200) }, "src_github velocity: a pull request page was refused as too heavy; reading it in smaller pages");
            if (replaying && replayKey && walk.replay?.[replayKey]) walk.replay![replayKey] = { ...walk.replay![replayKey]!, size: next, at: iso(now) };
            else walk.size = next;
            await save(r);
            continue;
          }
          const tries = !replaying ? record(key, String(err).slice(0, 200)) : 0;
          // One restart per baseline, from the window's start, whether the failing page is the saved cursor's or the first one: rereading
          // can change a dead cursor's page boundary, or let a page refused at its start be skipped like any other. The walk's own start is
          // kept as its `prior` place, so a PR created while this restart runs lands as news, not baseline.
          // A repo GitHub can't resolve is not cured by rereading: it is marked missing and retried a pass, never restarted within one. A
          // replay that finds it missing keeps the baseline done (the page stays for later), so live reads don't stop.
          if (goneRepo(err)) { gone.add(r.full); if (replaying) walk.done = true; break; }
          // A restart only has a cursor to drop when the walk is part-way: at the window's start there is nothing to re-read, and
          // restarting there would throw away the try count it just recorded, so a page refused every pass would take unbounded
          // passes before the walk-past branch below. With no cursor, the tries accumulate and the walk past happens on their count.
          if (!replaying && !!walk.after && !walk.restarted && (rejectedCursor(err) || tries >= UNREAD_TRIES)) {
            walk.restarted = true;
            log?.warn({ repo: r.full, after: walk.after, rejected: rejectedCursor(err) }, "src_github velocity: a pull request page can't be read; reading the window from its start");
            delete walk.unread?.[key]; // the refused cursor is never read again, so it must not drive a retry either
            walk.after = null;
            (s.prior ??= {}).prs ??= walk.began ?? walk.from;
            await save(r);
            continue;
          }
          // A page that still fails after the restart is not made readable by rereading it: looping on it would park the repo for
          // good (the page's boundary never changes). It is recorded and kept for a later replay, and the walk finishes so the repo
          // can baseline; the replay reads it and everything after it once its wait has passed.
          if (!replaying && (rejectedCursor(err) || tries >= UNREAD_TRIES)) {
            log?.warn({ repo: r.full, after: walk.after, rejected: rejectedCursor(err) }, "src_github velocity: a pull request page can't be read after its tries; recorded and replayed later");
            (walk.replay ??= {})[key] = { after: walk.after ?? null, at: iso(now), history: true };
            delete walk.unread?.[key];
            walk.done = true;
            walk.live ??= walk.began;
            await save(r);
            break;
          }
          // A replay that fails again restarts its own wait, so the passes in between read the newest page instead of this one. A cursor
          // GitHub rejects needs no waiting either: rereading from the baseline's start can change the page boundary, so it does now.
          if (replaying) {
            const entry = replayKey ? walk.replay?.[replayKey] : undefined;
            // A rejected cursor is replayed from the baseline's start: the entry moves with it, so a reread cut short (a deadline or a
            // transient error) still leaves the gap recorded for the next pass.
            if (entry && rejectedCursor(err)) { walk.after = null; walk.replay![`page:start`] = { ...entry, after: null, at: iso(now) }; if (replayKey !== "page:start") delete walk.replay![replayKey!]; await save(r); continue; }
            if (replayKey && entry) walk.replay![replayKey] = { ...entry, at: iso(now) };
            // The baseline is still done, whatever the replay found (a repo that momentarily doesn't resolve included): live reads must
            // not stop, and a repo that recovers reads the kept page as a replay, not as its never-finished baseline.
            walk.done = true;
          }
          // Not resolving now can't be cured by rereading this page: recorded for the caller, which keeps a baseline and marks the
          // repo missing (so it doesn't count as fetched) until a read succeeds. It must not leave the pass unfinished: a repo the
          // listing still shows would otherwise hold every pass open for as long as it stays unreadable.
          break;
        }
        if (res.data?.repository) answered.add(r.full);
        const conn = res.data.repository.pullRequests;
        const bad = pageErrors(res.errors).items;
        let old = false;
        let replay = false;
        let skipped = false;
        try {
          for (const [i, n] of (conn?.nodes ?? []).entries()) {
            const unread = bad.get(i);
            // A null node hides which PR it was: the page is read again next pass, and after its tries it is recorded and walked past.
            if (!n) {
              if (record(`page:${walk.after ?? "start"}#${i}`, unread?.text ?? "no content") < UNREAD_TRIES) { replay = true; break; }
              skipped = true;
              continue;
            }
            // A PR older than the window is outside it, not a row this read failed on: it neither counts as a PR the window holds nor as one
            // refused (a window whose every PR is older is genuinely empty for this read).
            if (n.updatedAt && n.updatedAt < walk.from) { old = true; continue; }
            sawPr = true; // an in-window PR the window holds, whether or not this read wrote its row
            // A field the row itself is made from came back refused: don't write nulls over a stored row; record it and go on.
            if (unread && !unread.rowSafe) { record(String(n.number), unread.text); continue; }
            // A page replayed after the baseline finished is sorted by update, so a PR merged since can have shifted onto it: that one is
            // news, while the page's original rows stay history.
            const historical = !replaying || !walk.live || !n.updatedAt || Date.parse(n.updatedAt) <= Date.parse(walk.live);
            const outcome = await writePr(r, n, history(r, "prs", n.updatedAt, historical), { record, skip: unread ? refusedTables(unread.fields) : undefined });
            if (outcome === "ok" && n.number) delete walk.unread?.[String(n.number)];
            if (outcome !== "skipped") landed = true;
            // A sub-page field GitHub refused: the row wrote from the fields it gave, so the refusal is recorded, and the page goes on.
            if (unread && outcome === "ok") record(String(n.number), unread.text);
          }
        } catch (err) {
          // A detail read (reviews, files, checks) that the rate limit or a sign-in change stops: the page is unread. A replay must keep its
          // `done` baseline and its page, or the next pass reads as a first baseline and buries a PR updated since as history.
          if (limited(err) || signInChanged(err)) { if (replaying) { resumeReplay(); walk.done = true; } }
          throw err;
        }
        // The same page is read again next pass as the replay it is: leaving the window not-done would make that pass a first baseline walk,
        // writing a PR updated since the original baseline as history instead of news.
        if (replay) { stopped(); if (replaying) walk.done = true; await save(r); break; }
        const last = `page:${walk.after ?? "start"}`;
        // This page's own unread records are done unless an item on it was walked past; a whole page clears them (and its replay).
        if (!skipped) {
          for (const k of Object.keys(walk.unread ?? {})) if (k.startsWith(`${last}#`)) delete walk.unread![k];
          // Its page-level failure record (`page:<cursor>`, not an item's `page:<cursor>#<i>`) is done with too: the page read.
          delete walk.unread?.[last];
          // A replayed page clears only once it is walked to the end (or past the baseline's boundary): a newer item can push the one it
          // skipped onto the next page, so a clean page that still has a next one keeps its replay until the rest is read too.
          if (walk.replay && (old || !conn?.pageInfo?.hasNextPage)) {
            delete walk.replay[replayKey ?? last];
            if (!Object.keys(walk.replay).length) delete walk.replay;
          }
        } else (walk.replay ??= {})[last] = { after: walk.after ?? null, at: iso(now), history: true };
        if (old || !conn?.pageInfo?.hasNextPage) {
          walk.done = true;
          walk.size = size;
          walk.live ??= walk.began;
          // Its unreadable-page attempts are done with: a page read from the start landed whole.
          for (const k of Object.keys(walk.unread ?? {})) if (k.startsWith("after:")) delete walk.unread![k];
          delete walk.restarted; // the window was read from its start: a later baseline may restart again
        } else walk.after = conn.pageInfo.endCursor;
        // The pass's budget is already gone as this page's cursor is saved: the next iteration's top-of-loop check cuts, but that happens
        // after this outcome is written, so mark it here (an unfinished walk is "in progress", not a refusal).
        if (!walk.done && over()) unfinished = true;
        // The window is whole here (a real connection answered, and no page was walked past). Nothing landing on a first walk is a genuinely
        // empty window, marked so a later reopen doesn't mistake it for the silent-done shape; a replay that lands nothing says so instead.
        if (walk.done && !Object.keys(walk.replay ?? {}).length) {
          const have = landed || sawPr || prsHaveRows.has(r.full.toLowerCase());
          if (!have && fromStart) { walk.empty = iso(now); note(r, "prs", "empty: the window was read whole with a real connection, no PRs in it"); }
          else note(r, "prs", landed ? "rows: the read landed PR rows" : (sawPr ? "refused: the page carried PRs its read couldn't write; kept for a retry" : (fromStart ? "rows: the window's PRs were already in the warehouse" : "current: pages before this replay already held the PRs")));
        } else if (unfinished) { note(r, "prs", "in progress: the pass ended before the walk finished; the next pass resumes it"); }
        else stopped();
        await save(r);
      }
    });
  };
  /** One repo's commit walk: the default branch back 365 days, or forward from its saved place. Also runs early for a repo whose hole is due. */
  const walkCommitsFor = async (r: Repo) => {
    const s = states.get(r.full)!;
    const c = (s.commits ??= {});
    // A window recorded as refused (no cursor to drop, so none to resume from) is read again once its wait has passed, never left
    // skipped for good: the gap is a real hole in the history and `source_new`/the app must not treat it as read.
    const hole = c.unread?.["page:start"];
    const reopening = !!hole && now - Date.parse(hole.at) >= UNREAD_LATER;
    /** Leave a targeted reopen's window through with its refusal kept: no `page:start` hole (nothing retried every six hours), and
     *  `startRefused` so a later overlap read can't report the unread window as empty. The refusal stays in the coverage verdict. */
    const leaveThrough = async (why: string, size: number = c.pageSize ?? COMMIT_PAGE) => {
      const start = c.holeSince ?? c.since ?? c.through;
      const through = c.through && (!start || c.through > start) ? c.through : (start ?? iso(now));
      log?.warn({ repo: r.full }, "src_github velocity: a commit window is still refused after its reopens; recorded and left through");
      note(r, "commits", why);
      s.commits = { through, pushed: r.pushed, began: c.began ?? s.prior?.commits ?? c.through ?? iso(now), startRefused: iso(now),
        ...(start ? { holeSince: start } : {}), ...(size < COMMIT_PAGE ? { pageSize: size } : {}),
        reopens: c.reopens ?? 0, ...(c.auditAt ? { auditAt: c.auditAt } : {}) };
      if (!s.cstats) s.cstats = { done: true };
      await save(r);
    };
    if (c.through && !c.since && c.pushed === r.pushed && !(r.pushed && now - Date.parse(r.pushed) < PUSH_RECHECK) && !reopening) return;
    if (over()) { overCut(); return true; }
    if (reopening) {
      // A targeted reopen (`auditAt` is set by `commitReset`; the one-time `WALK_REV` reopen has none) is bounded: each read that spends one
      // counts it here, and once MAX_REOPENS are spent this refusal leaves the window through with the refusal kept on the place, not as a
      // `page:start` hole retried every six hours forever.
      if (c.auditAt) {
        const spent = c.reopens ?? 0;
        if (spent >= MAX_REOPENS) {
          await leaveThrough("refused: the window's start page was refused on every targeted reopen; the window is left through with the refusal kept");
          return;
        }
        c.reopens = spent + 1;
        c.auditAt = iso(now);
      }
      // Re-open the refused window: clear the marker and `through` so the walk reads its start again; a commit pushed since the walk
      // began stays news (`began` is kept), and the gap is what this read fills. The bounded exit's own marker goes with it: this read is a
      // fresh attempt at the window's start, so a success writes "rows"/"empty" and a refusal records the hole (or the exit's marker) again.
      delete c.unread!["page:start"]; if (!Object.keys(c.unread!).length) delete c.unread;
      delete c.startRefused;
      c.through = undefined; delete c.afterTries; delete c.after; delete c.restarted;
      // The hole is read from the window's own start, not a boundary moved on by the wait (a commit in the first hours of the
      // original window would otherwise drop out for good).
      if (c.holeSince) { c.since = c.holeSince; delete c.holeSince; }
      // The re-read of a recorded hole is that window's own history, never news: its newest commit predates the hole, so a later
      // push retry must not turn a year of commits into events.
      if (!s.prior?.commits) (s.prior ??= {}).commits = c.began ?? c.since ?? iso(now);
    }
    const first = !c.through;
    /** A first read that lands no commit is the shape a false empty baseline leaves behind: it is recorded, so a reopen never mistakes it. */
    let landed = false;
    // A start-page hole still recorded leaves the window's oldest part unread: what a read writes before the hole's wait is that
    // history, never news (a push's overlap must not announce a year of commits), and only a read from the window's own start,
    // after the wait, fills the hole. `holeOpen` survives the `reopening` clear above (it is false then: that read fills it).
    const holeOpen = !first && (!!c.unread?.["page:start"] || !!c.startRefused);
    // The first walk's start is the news boundary a restart replays against: a commit pushed after the baseline began is news, not
    // history, even though the reread of the window is what reads it. A place saved before `began` existed (and a hole its older code
    // recorded) falls back to the re-baseline's saved place, then to when the hole was recorded: a commit pushed after those is news.
    if (first && !c.began) c.began = iso(now);
    const newsFrom = c.began ?? s.prior?.commits ?? c.through ?? c.unread?.["page:start"]?.at;
    const rereading = () => { if (!s.prior?.commits) (s.prior ??= {}).commits = c.began ?? c.top ?? c.since!; };
    const withStats = first && (c.stats ?? !c.since);
    const since = c.since ?? (c.through ? iso(Date.parse(c.through) - COMMIT_OVERLAP) : iso(now - BASELINE_DAYS * DAY));
    let after: string | null = c.after ?? null;
    let top: string | null = c.top ?? null;
    // A page GitHub refuses whole (an edge 5xx/timeout, which names no commit) is read in smaller pages before it counts as a failed
    // page: replaying the same heavy read every pass is what leaves a repo's window recorded as a hole with no commits in it.
    let pageSize = Math.max(COMMIT_PAGE_MIN, Math.min(c.pageSize ?? COMMIT_PAGE, COMMIT_PAGE));
    // One restart at a dead cursor per window (persisted as `restarted`): GitHub handing back a cursor it then rejects would otherwise
    // loop on the window's start until the deadline and hold every repo after this one. A restart that fails again falls to the
    // tries/walk-past branch below.
    for (;;) {
      try {
        for (;;) {
          const res = await gql(historyQuery(r, since, after, pageSize), true);
          const repository = res.data?.repository;
          if (repository) answered.add(r.full);
          // An answer with the repository and a default branch but no `history` connection read nothing: treating it as an empty page set
          // `through` to the window's start with no commits (bor-ghsa's shape). Genuine emptiness (no repository, no default branch, no
          // target) still reads as the end of the window; a missing connection is thrown into the page-failure path and recorded.
          if (!repository || (repository.defaultBranchRef && !repository.defaultBranchRef.target)
            || (repository.defaultBranchRef?.target && !repository.defaultBranchRef.target.history)) {
            throw new Error("a commits page came back without a history connection");
          }
          const hist = repository.defaultBranchRef?.target?.history;
          for (const node of hist?.nodes ?? []) {
            let row;
            try { row = commitRow(r.full, node); } catch (err) {
              log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: a commit was skipped");
              continue;
            }
            // A push's overlap read while a start-page hole is recorded is that window's history — except a commit pushed after the
            // walk began, which is news and stays so (the hole's later re-read can't turn an already-written row into an event).
            const asHistory = first || (holeOpen && !(newsFrom && node.committedDate > newsFrom));
            await put(COMMIT, row, history(r, "commits", node.committedDate, asHistory)); // a failed write ends this repo's read before its place is saved
            landed = true;
            if (!top || node.committedDate > top) top = node.committedDate;
          }
          if (hist?.pageInfo?.hasNextPage && hist.pageInfo.endCursor) {
            after = hist.pageInfo.endCursor;
            c.pageSize = pageSize; // a resumed read keeps the smaller size that read
            Object.assign(c, { since, after, top, stats: withStats });
            await save(r);
            if (over()) { overCut(); break; }
            continue;
          }
          const end = top && (!c.through || top > c.through) ? top : (c.through ?? since);
          // A read from the hole's own start fills it; a later-starting one (a push's overlap) leaves the hole recorded for its re-read.
          // A read that leaves the hole open keeps its own start too: a later retry of it, or the hole's own replay, must still read the
          // original window, not a boundary recomputed from this later place.
          const keeps = holeOpen ? { unread: { ...(c.unread ?? {}) }, ...(c.holeSince ? { holeSince: c.holeSince } : {}), ...(c.startRefused ? { startRefused: c.startRefused } : {}) } : {};
          const have = landed || commitsHaveRows.has(r.full.toLowerCase());
          s.commits = { through: end, pushed: r.pushed, ...(c.began ? { began: c.began } : {}), ...(pageSize < COMMIT_PAGE ? { pageSize } : {}), ...keeps,
            ...(first && !have ? { empty: iso(now) } : {}) };
          // A read that leaves the recorded start-page hole open (`holeOpen`) has not read the window whole, whatever it landed: the
          // empty claim is for a window read from its own start, and the hole's own replay is what can prove emptiness.
          note(r, "commits", !have ? (holeOpen ? "refused: the window's start page was never read whole; the refusal stays recorded" : "empty: the window was read whole with a real connection, no commits in it") : (landed ? "rows: the commit read landed rows" : "rows: the window's commits were already in the warehouse"));
          delete c.restarted; // the window was read to its end: a later baseline may restart once again
          if (withStats) s.cstats = { done: true };
          await save(r);
          break;
        }
      } catch (err) {
        if (limited(err) || signInChanged(err)) throw err;
        log?.warn({ repo: r.full, after, err: String(err).slice(0, 200) }, "src_github velocity: commits of a repo failed");
        // A repo GitHub no longer resolves can't be cured by rereading: it is marked missing and retried a pass.
        if (goneRepo(err)) { gone.add(r.full); note(r, "commits", refusedText(err)); break; }
        // A page refused as too heavy (an edge 5xx/timeout, no commit named) is read again in smaller pages, not counted as a failed
        // page: a heavy read that replays unchanged would leave `commits_through` at the window start with none of its commits.
        if (!rejectedCursor(err) && heavyPage(err) && pageSize > COMMIT_PAGE_MIN) {
          const next = Math.max(COMMIT_PAGE_MIN, Math.floor(pageSize / 2));
          log?.warn({ repo: r.full, after, size: pageSize, next, err: String(err).slice(0, 200) }, "src_github velocity: a commits page was refused as too heavy; reading it in smaller pages");
          pageSize = next;
          c.pageSize = next;
          await save(r);
          // The smaller size is saved, but the pass's deadline may already have gone: a retry now would let each remaining split attempt
          // its own 30-second read and overrun the budget into the next org's pass. The next pass starts at the saved size.
          if (over()) { overCut(); break; }
          continue;
        }
        // A cursor GitHub rejects would fail identically every pass, so `commits_through` would never be set: drop it and read the
        // window from its start again once. Any other page refusal is counted and treated the same after UNREAD_TRIES.
        const tries = (c.afterTries = (c.afterTries ?? 0) + 1);
        const giveUp = rejectedCursor(err) || tries >= UNREAD_TRIES;
        // One restart per window, persisted: `restarted` is carried in the place, so a page that fails again after a restart (or a
        // later pass at it) walks past instead of restarting again and again.
        if (after && giveUp && !c.restarted) {
          c.restarted = true;
          after = null;
          delete c.after;
          rereading(); // the reread is the same baseline window; a commit pushed since the restart is news
          await save(r);
          continue;
        }
        // A cursor refused again after the one restart is dropped here, never kept for every later pass: the walk's start is what
        // gets recorded below, so the repo baselines and the page is read again after its wait.
        if (after && giveUp) { after = null; delete c.after; rereading(); }
        note(r, "commits", refusedText(err));
        if (!after && giveUp) {
          // The window's own start page is refused and there is no cursor to drop: asking for the same place every pass would stall
          // the repo forever (`commits_through` never set, the pass unfinished). It is recorded in the repo's place and the window
          // marked through so the repo can baseline; a later read (a push, or a re-read) reads the gap again, so it isn't lost.
          // Through never moves backwards: a window re-opened and refused again keeps the place it already had.
          const through = c.through && c.through > since ? c.through : since;
          delete c.afterTries; // the window is recorded; its replay counts afresh
          // The hole keeps the window's own start (`holeSince`): reopening it after its wait must read the same 365 days, not a
          // boundary moved on by the wait. Its news boundary is the walk's start (or the older place's), so a push read while the hole
          // waits can't turn new commits into history.
          // `since` stays unset: a saved window with one is a walk part-way, and the next pass would resume it instead of waiting out the
          // hole. `holeSince` carries the start the reopened read must use.
          // A targeted reopen is bounded: its read counted itself at the reopening (or `commitReset` set `auditAt` for this one), so once
          // MAX_REOPENS are spent this refusal leaves the window through with the refusal in the coverage verdict, not as a `page:start`
          // hole retried every six hours forever. The record stays in `commits_read`, so the gap is never silently skipped.
          const reopens = c.auditAt ? (c.reopens ?? 0) : undefined;
          if (reopens != null && reopens >= MAX_REOPENS) {
            await leaveThrough(`${refusedText(err).slice(0, 120)}; left through after its reopens`, pageSize);
            break;
          }
          s.commits = { through, pushed: r.pushed, began: c.began ?? s.prior?.commits ?? c.through ?? iso(now), holeSince: c.holeSince ?? c.since ?? since,
            ...(pageSize < COMMIT_PAGE ? { pageSize } : {}), ...(reopens != null ? { reopens, auditAt: c.auditAt } : {}),
            unread: { ...(c.unread ?? {}), "page:start": { at: iso(now), error: String(err).slice(0, 200), tries } } };
          // Nothing was read to add stats to, so a walk that hasn't started is done; an unfinished or pending one keeps its own state
          // (a cursor, or a recorded retry) rather than losing the commits it hasn't enriched yet.
          if (!s.cstats) s.cstats = { done: true };
          await save(r);
          break;
        }
        // Nothing was recorded for this page (a partial first read): the place still needs it, so the pass isn't finished.
        cutPass("a commits page was refused and nothing was recorded");
      }
      break;
    }

  };

  // The walk is the pass's last section, so a pass whose earlier reads use all ten minutes never reaches a repo that owes a read: its replay
  // (or retry) is kept, re-saved unchanged, and never spends a pass — the frozen-row shape. Repos with a read actually owed go first, before
  // the long sections can spend the budget; everything else is still walked after them, exactly as before.
  const owedList = repos.filter(owed);
  const earlyPrs = owedList.filter(owedPrs);
  let restHeld = false;
  const byPush = [...repos].sort((a, b) => (b.pushed ?? "").localeCompare(a.pushed ?? ""));
  const jobsSince = iso(now - JOBS_DAYS * DAY);
  // 9. Jobs of completed runs, after the PR details: one REST call per run is the pass's biggest spend, and it must not starve them.
  // Only runs of the last JOBS_DAYS on the repo's default branch are read (the rest keep their summary row), so the backlog is bounded
  // and a skipped run is never chosen, so it is not retried and holds nothing open.
  const readJobs = async () => {
    await each(restHeld ? [] : byPush, async (r) => {
      const rs = (states.get(r.full)!.runs ??= {});
      if (!r.branch || (rs.blocked && now - Date.parse(rs.blocked) < UNREAD_LATER)) return;
      if (over()) { overCut(); return true; }
      try {
        // Jobs of completed runs, once per attempt: mostly newest first, with a few of the oldest so a busy repo's backlog still moves.
        const pendingJobs = async (order: "DESC" | "ASC", limit: number) => (await store.pool.query(
          `SELECT run_id, run_attempt, created_at_src, baseline FROM src_github.wf_run WHERE lower(repo) = $1 AND status = 'completed' AND (jobs_attempt IS NULL OR jobs_attempt < run_attempt) AND created_at_src >= $2 AND head_branch = $3
           ORDER BY created_at_src ${order} LIMIT ${limit}`, [r.full.toLowerCase(), jobsSince, r.branch])).rows as { run_id: string; run_attempt: number; created_at_src: string; baseline: boolean }[]; // as: the columns selected above
        const pending = [...new Map([...await pendingJobs("DESC", JOBS_PER_REPO - JOBS_OLDEST), ...await pendingJobs("ASC", JOBS_OLDEST)].map((x) => [x.run_id, x])).values()];
        for (const run of pending) {
          if (over()) { overCut(); break; }
          try {
            for (let jobPage = 1; jobPage <= 5; jobPage++) {
              const jobs = (await gh.request(org, "GET", `/repos/${r.full}/actions/runs/${Number(run.run_id)}/attempts/${Number(run.run_attempt)}/jobs?per_page=100&page=${jobPage}`, undefined, { deadline }))?.jobs;
              for (const job of Array.isArray(jobs) ? jobs : []) if (job?.id) await put(WF_JOB, jobRow(r.full, run, job), run.baseline);
              if (!Array.isArray(jobs) || jobs.length < 100) break;
            }
          } catch (err) {
            // A run deleted since it was listed has no jobs to read: it is marked read, and the repo's other runs go on.
            if (!/failed \(404\)/.test(String(err))) throw err;
            log?.warn({ repo: r.full, run: run.run_id }, "src_github velocity: a workflow run was deleted before its jobs were read");
          }
          await put(WF_RUN, { repo: r.full, run_id: run.run_id, jobs_attempt: run.run_attempt }, true); // bookkeeping, not a change of the run
        }
      } catch (err) {
        if (signInChanged(err)) throw err;
        if (limited(err)) { cutPass("the rate reserve ended this pass"); return true; } // the REST reserve holds the Actions reads only
        log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: the jobs of a repo's workflow runs can't be read; tried again in 6 hours");
        rs.blocked = iso(now);
      }
      await save(r);
    });
  };

  try {
    // Inside the pass's own error handling, so a rate limit or a sign-in change here ends the pass the same way it does anywhere else.
    if (owedList.length) {
      await walkBaseline(earlyPrs);
      await each(owedList.filter(owedCommits), (r) => walkCommitsFor(r));
    }

    // 0. Workflow runs: every repo's newest runs come first, before the pull request and commit reads (page 1, the newest 100; after that at most hourly through one stable URL, an unchanged list is a free 304), so a repo shows this week's CI on the first pass.
    // A repo GitHub won't answer for (no Actions access) is logged and left for later: it never fails the pass.
    const windowStart = iso(now - RUN_DAYS * DAY);
    const takeRuns = async (r: Repo, rs: NonNullable<State["runs"]>, fresh: boolean, at: number, since: string, began: string | null) => {
      const body = await gh.request(org, "GET", `/repos/${r.full}/actions/runs?per_page=100&page=${at}`, undefined, { deadline });
      const runs: any[] = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
      let stale = false;
      let top: string | null = null;
      for (const run of runs) {
        if (!run?.id || !run.created_at) continue;
        if (run.created_at < since) { stale = true; continue; }
        // A first read of a repo is its history, not news; while its walk is pending, rows created after the walk began are news.
        const edge = began ?? rs.hist?.began;
        await put(WF_RUN, runRow(r.full, run), edge ? run.created_at <= edge : fresh);
        if (!top || run.created_at > top) top = run.created_at;
      }
      return { count: runs.length, old: stale, top };
    };
    await each(byPush, async (r) => {
      const s = states.get(r.full)!;
      const rs = (s.runs ??= {});
      if (rs.blocked && now - Date.parse(rs.blocked) < UNREAD_LATER) return;
      const fresh = !rs.through;
      if (!fresh && now - Date.parse(rs.checked ?? "") < RUNS_EVERY) return;
      if (over()) { overCut(); return true; }
      try {
        const take = (at: number, since: string, began: string | null) => takeRuns(r, rs, fresh, at, since, began);
        const began = iso(now);
        const since = rs.through ? iso(Math.max(Date.parse(windowStart), Date.parse(rs.through) - RUN_OVERLAP)) : windowStart;
        let top: string | null = rs.live?.top ?? null;
        let more = false;
        let whole = true;
        const fold = (got: { top: string | null }) => void (got.top && (!top || got.top > top) && (top = got.top));
        const resumeAt = rs.live?.page ?? 1;
        if (resumeAt > 1) fold(await take(1, since, null)); // the newest runs moved on while the read was paused
        for (let page = resumeAt; ; page++) {
          const got = await take(page, since, null);
          fold(got);
          if (got.old || got.count < 100) break;
          if (fresh) { more = true; break; } // the walk behind re-reads from page 1
          if (over()) {
            // The next page is the place to resume from: a busy repo's catch-up spans passes instead of starting over.
            rs.live = { page: page + 1, ...(top ? { top } : {}) };
            await save(r);
            overCut();
            whole = false;
            break;
          }
        }
        // A list cut part-way leaves the place where it was: the pages skipped are read again.
        if (whole) {
          rs.through = top && (!rs.through || top > rs.through) ? top : rs.through ?? began;
          rs.checked = iso(now);
          delete rs.blocked;
          delete rs.live;
          if (fresh && more) rs.hist = { page: 1, began }; // from page 1 again: a run listed late behind the newest 100 is covered by the walk
        }
      } catch (err) {
        if (signInChanged(err)) throw err;
        // The REST reserve holds the Actions reads only: the GraphQL reads below have their own quota and go on; the place is kept.
        if (limited(err)) { cutPass("the rate reserve ended this pass"); restHeld = true; return true; }
        log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: workflow runs of a repo can't be read (the GitHub App needs Actions read access); tried again in 6 hours");
        s.runs = { ...(s.runs ?? {}), blocked: iso(now) };
      }
      await save(r);
    });
    // 1. Pull requests the issue sync saw change since their rows were read (repos whose baseline walk finished; the others are read by the walk).
    const ready = repos.filter((r) => states.get(r.full)?.prs?.done);
    if (ready.length) {
      const byName = new Map(ready.map((r) => [r.full.toLowerCase(), r]));
      const names = [...byName.keys()];
      const queue = (await store.pool.query(
        `SELECT i.repo, i.number, i.source_updated_at FROM src_github.issue i LEFT JOIN src_github.pr_stat s ON s.repo = i.repo AND s.pr_number = i.number
         WHERE i.kind = 'pr' AND lower(i.repo) = ANY($1) AND i.source_updated_at >= $2 AND (s.pr_number IS NULL OR s.source_updated_at < i.source_updated_at)
         ORDER BY i.source_updated_at DESC LIMIT ${QUEUE_LIMIT}`, [names, new Date(now - BASELINE_DAYS * DAY).toISOString()])).rows as { repo: string; number: number; source_updated_at: string }[];
      // A recent PR whose head still has a check running, or an open one with no check yet, is read again (GitHub doesn't always touch the PR when CI starts or finishes), until its checks have settled.
      const running = (await store.pool.query(
        `SELECT s.repo, s.pr_number AS number, s.source_updated_at FROM src_github.pr_stat s WHERE lower(s.repo) = ANY($1) AND s.source_updated_at >= $2
         AND (EXISTS (SELECT 1 FROM src_github.ci_check c WHERE c.repo = s.repo AND c.pr_number = s.pr_number AND c.head_sha = s.head_sha AND c.status <> 'completed')
           OR (s.state = 'open' AND NOT EXISTS (SELECT 1 FROM src_github.ci_check c WHERE c.repo = s.repo AND c.pr_number = s.pr_number AND c.head_sha = s.head_sha)))
         ORDER BY s.source_updated_at DESC LIMIT ${RUNNING_LIMIT}`, [names, new Date(now - RUNNING_DAYS * DAY).toISOString()])).rows as { repo: string; number: number; source_updated_at: string }[];
      // A running PR's own last update, never the pass time: a baseline PR retried here must still compare as history, not turn into news.
      for (const q of running) if (!queue.some((x) => x.repo.toLowerCase() === q.repo.toLowerCase() && x.number === q.number)) queue.push(q);
      // A batched read GitHub refuses outright (a request-level 5xx after the client's own retries) is split in half and sent again
      // (20 → 10 → 5 → 1): the heaviest query is the one the edge is most likely to refuse, and the rest of the batch must still land.
      // Only an item still refused at a batch of one is left due for the next pass; the other sections of this pass still run.
      const work: { repo: string; number: number; source_updated_at: string }[][] = [];
      for (let i = 0; i < queue.length; i += PR_BATCH) work.push(queue.slice(i, i + PR_BATCH));
      for (let w = 0; w < work.length && !over(); w++) {
        const batch = work[w]!.filter((q) => byName.has(q.repo.toLowerCase()));
        if (!batch.length) continue;
        const byRepo = new Map<string, { n: number; at: string }[]>();
        for (const q of batch) byRepo.set(q.repo.toLowerCase(), [...(byRepo.get(q.repo.toLowerCase()) ?? []), { n: q.number, at: q.source_updated_at }]);
        const body = [...byRepo].map(([name, nums], k) => {
          const r = byName.get(name)!;
          return `r${k}: repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ ${nums.map((x) => `p${x.n}: pullRequest(number:${Number(x.n)}){...PR}`).join(" ")} }`;
        }).join("\n");
        let res: any;
        try {
          res = await gql(`query{ ${body} rateLimit{cost remaining} } ${PR_FRAGMENT}`);
        } catch (err) {
          if (signInChanged(err) || limited(err) || !requestFailure(err)) throw err;
          if (batch.length > 1) {
            const half = Math.ceil(batch.length / 2);
            work.splice(w + 1, 0, batch.slice(0, half), batch.slice(half));
            log?.warn({ org, count: batch.length, err: String(err).slice(0, 200) }, "src_github velocity: a batched pull request read was refused; reading it in smaller batches");
            continue;
          }
          // One PR the edge still refuses: record it as unread on its repo (the next pass reads it again), and go on with the others.
          log?.warn({ org, repo: batch[0]!.repo, number: batch[0]!.number, err: String(err).slice(0, 200) }, "src_github velocity: a pull request read was refused; left for the next pass");
          const r = byName.get(batch[0]!.repo.toLowerCase());
          if (r) {
            const walk = (states.get(r.full)!.prs ??= { from: iso(now - BASELINE_DAYS * DAY), began: iso(now) });
            // Keep the record's original history boundary and flag: a retry of a read that failed later must compare the same PR update
            // against the same instant, or a change between the two would be written as history and never reach `source_new`.
            const prev = walk.unread?.[String(batch[0]!.number)];
            remember((walk.unread ??= {}), String(batch[0]!.number), String(err).slice(0, 200), { at: prev?.at ?? iso(now), history: prev?.history ?? false });
            refusedThisPass.add(`${r.full.toLowerCase()}|${batch[0]!.number}`);
          }
          continue;
        }
        for (const [k, name] of [...byRepo.keys()].entries()) if (res.data?.[`r${k}`]) answered.add(byName.get(name)!.full);
        // A repo or the whole page errored: nothing in it is usable, so it stays due and the others in the batch land.
        // An error that names one PR (`p<n>`) still lets that PR's readable rows land (`keepDue` leaves it due for the refused parts).
        const failed = new Set<string>((Array.isArray(res.errors) ? res.errors : []).map((e: any) => (Array.isArray(e?.path) ? e.path.slice(0, 2).join("/") : "")));
        const bad = pageErrors(res.errors, PR_SUBPAGE, true);
        for (const [k, [name, nums]] of [...byRepo].entries()) {
          const r = byName.get(name)!;
          const walk = (states.get(r.full)!.prs ??= { from: iso(now - BASELINE_DAYS * DAY), began: iso(now) });
          // A live read is never history: a later successful retry writes the row as news.
          const items = bad.byRepo.get(String(k));
          for (const { n, at } of nums) {
            if (failed.has(`r${k}`) || failed.has("")) continue;
            const refused = items?.get(n);
            // A PR the baseline walk recorded before it could read stays history here: its retry landing through the issue queue is not
            // news, unless the issue row changed since that first attempt (then the PR itself moved and this read is news).
            const mark = walk.unread?.[String(n)];
            const historical = mark?.history === true && !(mark.at && Date.parse(at) > Date.parse(mark.at));
            const record = (key: string, error: string) => remember((walk.unread ??= {}), key, error, { at: iso(now), history: historical });
            // This item's own row fields were refused, or the PR itself: nothing safe to write.
            if (failed.has(`r${k}/p${n}`) && (!refused || !refused.rowSafe)) { record(String(n), refused?.text ?? "no content"); continue; }
            if (refused) record(String(n), refused.text); // a refused sub-page is kept, the rest of the PR lands
            const outcome = await writePr(r, res.data?.[`r${k}`]?.[`p${n}`] ?? null, historical ? history(r, "prs", res.data?.[`r${k}`]?.[`p${n}`]?.updatedAt, true) : false, { record, keepDue: true, skip: refused ? refusedTables(refused.fields) : undefined });
            if (outcome === "ok" && !refused) delete walk.unread?.[String(n)];
          }
        }
      }
      if (queue.length && over()) overCut();
    }

    // 2. Default-branch commits of repos pushed to since their last read, or still in their first walk.
    await each(repos, (r) => walkCommitsFor(r));

    // 3. Releases and deployments, hourly per repo (a first read at once): the newest page of several repos per query, further pages only while a page is all inside the window.
    const due = repos.filter((r) => { const s = states.get(r.full)!; return !s.releases?.through || !s.deployments?.through || now - Date.parse(s.checked ?? "") >= RELDEP_EVERY; });
    for (let i = 0; i < due.length; i += REPO_BATCH) {
      if (over()) { overCut(); break; }
      const batch = due.slice(i, i + REPO_BATCH);
      const page = (kind: "releases" | "deployments") => kind === "releases"
        ? `releases(first:50, orderBy:{field:CREATED_AT, direction:DESC}, after:$AFTER){pageInfo{hasNextPage endCursor} nodes{id tagName name isDraft isPrerelease createdAt publishedAt url tagCommit{oid}}}`
        : `deployments(first:50, orderBy:{field:CREATED_AT, direction:DESC}, after:$AFTER){pageInfo{hasNextPage endCursor} nodes{id environment createdAt commit{oid} latestStatus{state createdAt}}}`;
      const fetchPage = async (rs: Repo[], kind: "releases" | "deployments", afters: Map<string, string | null>) => {
        const q = rs.map((r, k) => `r${k}: repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ ${page(kind).replace("$AFTER", afters.get(r.full) ? JSON.stringify(afters.get(r.full)) : "null")} }`).join("\n");
        const res = await gql(`query{ ${q} rateLimit{cost remaining} }`);
        // A repo counts as read only if its connection answered: `r<k>` present but a repo-level or connection error leaves it null,
        // which is the "can't resolve right now" case that must keep the missing marker.
        for (const [k, r] of rs.entries()) if (kind === "releases" ? res.data?.[`r${k}`]?.releases : res.data?.[`r${k}`]?.deployments) answered.add(r.full);
        // An error on the repo (`r<k>`) or its whole connection is that repo's: recorded and stepped past, the batch's others land.
        // An error on one node leaves the rest of the page usable: that node is recorded and not written (a stored row keeps its values).
        const refused = new Map<string, string>();
        const items = new Map<string, ItemErrors>();
        for (const e of Array.isArray(res.errors) ? res.errors : []) {
          const path = Array.isArray(e?.path) ? e.path : [];
          const k = /^r(\d+)$/.exec(String(path[0]))?.[1];
          if (!k || !rs[Number(k)]) continue;
          const full = rs[Number(k)]!.full;
          const text = `${e?.type ?? "ERROR"}: ${String(e?.message ?? "").slice(0, 160)}`;
          // `r<k>` or `r<k>/<connection>` refuses the repo or its whole connection; deeper (`…/nodes/<i>/…`) names one item.
          const at = path.indexOf("nodes");
          const index = at >= 0 ? Number(path[at + 1]) : NaN;
          if (!Number.isInteger(index)) { if (!refused.has(full)) refused.set(full, text); continue; }
          const list = items.get(full) ?? items.set(full, new Map()).get(full)!;
          const cur = list.get(index);
          list.set(index, { text: cur ? `${cur.text}; ${text}` : text, rowSafe: false, fields: [...(cur?.fields ?? []), ""] });
        }
        return rs.map((r, k) => {
          const repo = res.data?.[`r${k}`];
          return { r, conn: repo?.[kind] as { nodes?: any[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string } } | undefined, read: !!repo, error: refused.get(r.full), items: items.get(r.full) };
        });
      };
      for (const kind of ["releases", "deployments"] as const) {
        const pending = new Map<string, Repo>(batch.map((r) => [r.full, r]));
        const afters = new Map<string, string | null>();
        const newest = new Map<string, string>();
        // A page an earlier pass walked past (an item it couldn't read) is read again once its own wait has passed: a refusal that
        // cleared isn't lost for good, and replaying its rows is a no-op. Every skipped page keeps its own cursor and wait.
        const redo = new Map<string, string | null>(); // repo -> the replay cursor this pass reads from
        const redoing = new Set<string>();
        for (const r of batch) {
          const at = states.get(r.full)![kind];
          const ready = Object.entries(at?.redo ?? {}).filter(([, v]) => now - Date.parse(v.at) >= UNREAD_LATER);
          if (ready.length) {
            const first = ready[0]![1];
            redoing.add(r.full);
            redo.set(r.full, first.after);
            afters.set(r.full, first.after);
          }
          if (!redoing.has(r.full) && at?.after) afters.set(r.full, at.after); // resume a walk an earlier pass left part-way
          if (at?.top) newest.set(r.full, at.top);
        }
        while (pending.size && !over()) {
          let results;
          try { results = await fetchPage([...pending.values()], kind, afters); } catch (err) {
            if (limited(err) || signInChanged(err)) throw err;
            // The refusal itself stops this batch, so it is the pass's cut even if the clock ran out while the read was in flight.
            cutPass("a releases/deployments batch was refused");
            log?.warn({ kind, err: String(err).slice(0, 200) }, "src_github velocity: a releases/deployments read failed");
            break;
          }
          for (const { r, conn, read, error, items } of results) {
            const s = states.get(r.full)!;
            const through = s[kind]?.through;
            // A replayed page is one an earlier walk skipped: its rows keep the baseline-ness of the walk that skipped them, and it is
            // read from the start of the window, not the hourly overlap (the skipped item can be older than the overlap).
            const replay = redoing.has(r.full) ? s[kind]?.redo?.[`page:${afters.get(r.full) ?? "start"}`] : undefined;
            // What a replayed page writes keeps the baseline-ness of the walk that skipped it; a fresh first read is history. A row newer
            // than the page's own boundary was created since it was skipped (a replay reads the page again from the top): that one is news.
            const pageFirst = replay ? replay.history === true : !through;
            // A row created after the page was skipped landed while its replay waited: that one is news, the page's own rows stay history.
            const first = (createdAt: string | null | undefined) => pageFirst && !(!!replay && !!createdAt && createdAt > replay.at);
            const stop = through && kind === "deployments" && !replay ? Date.parse(through) - DEPLOYMENT_OVERLAP : now - BASELINE_DAYS * DAY;
            const start = `page:${afters.get(r.full) ?? "start"}`;
            /** This page was read whole: its replay entry (if any) is done with. */
            const done = () => {
              if (replay && s[kind]?.redo?.[start]) { delete s[kind]!.redo![start]; if (!Object.keys(s[kind]!.redo!).length) delete s[kind]!.redo; }
            };
            const record = (key: string, text: string) => remember(((s[kind] ??= {}).unread ??= {}), key, text, { at: iso(now) });
            if (error || conn === null) {
              // A repo GitHub no longer resolves answers this way too: count it as missing (the caller keeps its place and retries).
              if (error && goneRepo(error)) { gone.add(r.full); pending.delete(r.full); continue; }
              // A connection GitHub refused or won't resolve isn't an empty one: recorded, and stepped past rather than retried forever.
              record("connection", error ?? "NOT_FOUND: the repository's connection is null");
              // A repo still walking its first window keeps the place it reached (after) when it has read a page, so a later pass resumes
              // there instead of a short `through` hiding the pages it never read. One that hasn't read anything, or already has a place,
              // is stepped past: the refusal is recorded and the hourly walk reads it again.
              if (!through && !newest.get(r.full)) {
                // The first read was refused: stepped past so the repo can baseline, and a later walk of the window is history, not
                // news, until that walk reaches the end (which clears `fresh`).
                s[kind] = { ...s[kind], through: iso(stop), fresh: true };
              } else if (!through) {
                // Pages were read: keep the cursor it reached (the refused page is read again) rather than claim the window is covered.
                s[kind] = { ...s[kind], top: newest.get(r.full) };
              }
              // A replay the connection refused again restarts its own wait: the passes in between read the newest page, not this one.
              if (replay && s[kind]?.redo?.[start]) s[kind]!.redo![start] = { ...replay, at: iso(now) };
              pending.delete(r.full);
              await save(r);
              continue;
            }
            if (!conn) {
              // A repo GitHub didn't answer for this page (its `repository` is null with no error): leave its place as it was and try next hour.
              if (!read) { pending.delete(r.full); continue; }
              // An empty connection is a read answer: mark it through from the start of the window, nothing to page.
              pending.delete(r.full);
              s[kind] = { ...s[kind], through: through ?? iso(stop) };
              done();
              continue;
            }
            let reachedOld = false;
            let failed = false;
            for (const [i, node] of (conn?.nodes ?? []).entries()) {
              if (Date.parse(node?.createdAt) < stop) { reachedOld = true; continue; }
              const err = items?.get(i);
              if (err) { record(`page:${afters.get(r.full) ?? "start"}#${i}`, err.text); failed = true; continue; } // recorded, not written: the stored row keeps its values
              let row;
              try { row = kind === "releases" ? releaseRow(r.full, node) : deploymentRow(r.full, node); } catch (err) {
                log?.warn({ repo: r.full, kind, err: String(err).slice(0, 200) }, "src_github velocity: an item was skipped");
                record(`page:${afters.get(r.full) ?? "start"}#${i}`, String(err));
                failed = true;
                continue;
              }
              await put(kind === "releases" ? RELEASE : DEPLOYMENT, row, history(r, kind, node.createdAt, first(node.createdAt))); // a failed write ends the pass before the place is saved
              if (!newest.get(r.full) || node.createdAt > newest.get(r.full)!) newest.set(r.full, node.createdAt);
            }
            // A page with an unread node is replayed from its own cursor (what landed is a no-op then), up to UNREAD_TRIES; after that the
            // walk goes past it and the record stays in the repo's place, so nothing is lost silently.
            const key = `page:${afters.get(r.full) ?? "start"}`;
            const unread = (s[kind] ??= {}).unread ?? {};
            // The connection answered, so an earlier refusal of it is done with.
            for (const x of Object.keys(unread)) if (!x.startsWith("page:")) delete unread[x];
            s[kind] = { ...s[kind], unread };
            const pageKeys = Object.keys(unread).filter((x) => x.startsWith(`${key}#`));
            const tries = failed ? Math.max(0, ...pageKeys.map((x) => unread[x]!.tries ?? 1)) : 0;
            // The replay is the next pass's, not this one's: this repo's `after` stays where it was, so it resumes on the same page.
            if (failed && tries < UNREAD_TRIES) { pending.delete(r.full); await save(r); continue; }
            // A page read whole clears its records and its replay; one walked past after its tries keeps them, with its own place to
            // read again later, so the skipped item stays visible and recoverable.
            if (!failed) { for (const x of Object.keys(unread)) if (x.startsWith(`${key}#`)) delete unread[x]; }
            if (failed) {
              // Written every time this page fails, a replay that failed again included: its wait restarts, so the passes in between read
              // the newest page instead of this one, and the refused item is tried again only after UNREAD_LATER.
              const history0 = !through || replay?.history === true;
              (s[kind] ??= {}).redo ??= {};
              s[kind]!.redo![key] = { after: afters.get(r.full) ?? null, at: iso(now), history: history0 };
            } else done();
            if (reachedOld || !conn.pageInfo?.hasNextPage || !!replay) { // a replay is this repo's page for the pass: its own cursor, not the walk's
              pending.delete(r.full);
              const seen = newest.get(r.full);
              // The window's first read is still in progress while a page is walked past or unread: what its pages write stays history.
              // Reaching the end with nothing skipped completes it, so what comes later is live again. A skipped page alone doesn't keep
              // the window fresh: its own replay entry already carries the baseline flag its rows are written with.
              const fresh = !!(s[kind]?.fresh && (failed || conn.pageInfo?.hasNextPage));
              // A replay is this repo's page for the pass, not its walk: it must not move the walk's place. Advancing `through` to the
              // replayed page, or dropping a part-walked `after`, would hide the pages between them from every later overlap walk.
              const next: NonNullable<State[typeof kind]> = replay
                ? {
                  ...(through ? { through } : {}), ...(s[kind]?.after !== undefined ? { after: s[kind]!.after } : {}), ...(s[kind]?.top ? { top: s[kind]!.top } : {}),
                  ...(fresh ? { fresh: true } : {}), ...(Object.keys(unread).length ? { unread } : {}), ...(s[kind]?.redo ? { redo: s[kind]!.redo } : {}),
                }
                : {
                  through: seen && (!through || seen > through) ? seen : (through ?? iso(stop)),
                  ...(fresh ? { fresh: true } : {}), ...(Object.keys(unread).length ? { unread } : {}),
                  ...(s[kind]?.redo ? { redo: s[kind]!.redo } : {}),
                };
              s[kind] = next;
            } else {
              afters.set(r.full, conn.pageInfo.endCursor ?? null);
              // The rest of the place (a `fresh` first read, its `through`) is kept: only the cursor moves.
              s[kind] = { ...s[kind], ...(through ? { through } : {}), after: conn.pageInfo.endCursor ?? null, top: newest.get(r.full), ...(Object.keys(unread).length ? { unread } : {}) };
              await save(r);
            }
          }
        }
        // A repo still pending here was refused by the batch read itself before any of its pages were recorded; a per-repo refusal
        // records itself and leaves `pending`, so this is a pass that couldn't finish the batch. A deadline that ends the loop with
        // repos still to read is the budget's cut, not a refusal.
        if (pending.size) { if (over()) overCut(); else cutPass("a releases/deployments batch was refused"); }
      }
      for (const r of batch) {
        const s = states.get(r.full)!;
        if (s.releases?.through && s.deployments?.through) s.checked = new Date(now).toISOString();
        await save(r);
      }
    }

    // 4. The baseline walk for every repo whose PR walk didn't run early: one owed only its commits (walked first above) still reaches its
    //    PR baseline here, so a pass never reports finished with a repo's PR history unread merely because its commits were the part owed.
    const walkedEarly = new Set(earlyPrs.map((r) => r.full));
    await walkBaseline(repos.filter((r) => !walkedEarly.has(r.full)));

    // 5. An owner whose issues aren't synced (a coverage naming repos of an org the instance doesn't otherwise read) has no issue rows to say which PRs changed:
    // the newest-updated pages are read again each pass, back to the last complete pass less an overlap.
    if (!issuesSynced) {
      for (const r of repos) {
        const s = states.get(r.full)!;
        if (!s.prs?.done) continue;
        const started = new Date(now).toISOString();
        const from = iso(Date.parse(s.prs.live ?? started) - LIVE_OVERLAP);
        let after: string | null = null;
        let whole = false;
        let skippedAny = false;
        /** A page read threw with nothing recorded for it: the live window re-reads from `from` next pass, so only this counts as cut. */
        let unrecorded = false;
        // A repo whose baseline had to read smaller pages (its full page is refused as too heavy) keeps that size for its live reads too,
        // or every later read of it would be refused the same way and its changes would never land.
        let size = Math.max(WALK_PAGE_MIN, Math.min(s.prs.size ?? WALK_PAGE, WALK_PAGE));
        try {
          while (!over()) {
            let res;
            try {
              res = await gql(prPage(r, after, size), true, true);
              // A missing `pullRequests` connection read nothing; keep the live window open and retry it rather than calling it whole.
              if (!res.data?.repository?.pullRequests) failPage(res.errors);
            } catch (err) {
              if (limited(err) || signInChanged(err)) throw err;
              // A page refused whole because it was too heavy is read again in smaller pages, and the repository keeps that size for later
              // passes: a live read that replays the same refused query would otherwise never land the repo's new PRs.
              if (!rejectedCursor(err) && heavyPage(err) && size > WALK_PAGE_MIN) {
                size = Math.max(WALK_PAGE_MIN, Math.floor(size / 2));
                log?.warn({ repo: r.full, size, err: String(err).slice(0, 200) }, "src_github velocity: a recent pull request page was refused as too heavy; reading it in smaller pages");
                s.prs.size = size;
                await save(r);
                continue;
              }
              throw err;
            }
            if (res.data?.repository) answered.add(r.full);
            const conn: any = res.data.repository.pullRequests;
            const bad = pageErrors(res.errors).items;
            let old = false;
            const record = (key: string, error: string) => remember((s.prs!.unread ??= {}), key, error, { at: iso(now), history: false });
            let nulled = false;
            let pageGap = false;
            for (const [i, n] of (conn?.nodes ?? []).entries()) {
              const unread = bad.get(i);
              // A null node hides which PR it was: the page is replayed a few times, then walked past so the PRs after it still land. A
              // walked-past one keeps the live window's start where it was, so that page is read again next pass rather than its PR lost.
              if (!n) {
                if (record(`page:${after ?? "start"}#${i}`, unread?.text ?? "no content") < UNREAD_TRIES) nulled = true;
                else skippedAny = true;
                pageGap = true;
                continue;
              }
              if (unread && !unread.rowSafe) { record(String(n.number), unread.text); continue; } // its row's own field is missing: keep the stored one
              if (n.updatedAt && n.updatedAt < from) { old = true; continue; }
              const outcome = await writePr(r, n, false, { record, skip: unread ? refusedTables(unread.fields) : undefined });
              if (unread && outcome === "ok") record(String(n.number), unread.text);
            }
            if (nulled) break;
            // This page read whole: its own null-node records are done with, so the saved place stops reporting a gap that has landed.
            if (!pageGap) for (const k of Object.keys(s.prs!.unread ?? {})) if (k.startsWith(`page:${after ?? "start"}#`)) delete s.prs!.unread![k];
            if (old || !conn?.pageInfo?.hasNextPage) { whole = true; break; }
            after = conn.pageInfo.endCursor;
          }
        } catch (err) {
          if (limited(err) || signInChanged(err)) throw err;
          log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: a repo's recent pull requests couldn't be read");
          if (goneRepo(err)) gone.add(r.full); // the caller marks it missing; it must not keep every pass unfinished as well
          else unrecorded = true; // nothing on the page was recorded: the pass isn't a complete read of this live window
        }
        if (whole && !skippedAny) { s.prs.live = started; s.prs.size = size; }
        // A repo GitHub can't resolve is marked missing by the caller (retried a pass), not left holding every pass open. A null node or
        // a page walked past is recorded for a later read and doesn't cut the pass; a deadline or an unrecorded failure does.
        else if (!gone.has(r.full) && (over() || unrecorded)) {
          if (unrecorded) cutPass("the live PR window was cut on an unrecorded page failure");
          else overCut();
        }
      }
    }
    // 8. The workflow runs' history (the 21 weeks behind the newest runs), repos pushed to most recently first. Their jobs are step 9, after the PR details.
    await each(restHeld ? [] : byPush, async (r) => {
      const s = states.get(r.full)!;
      const rs = (s.runs ??= {});
      if (rs.blocked && now - Date.parse(rs.blocked) < UNREAD_LATER) return;
      if (over()) { overCut(); return true; }
      try {
        const hist = rs.hist;
        const take = (at: number, since: string, began: string | null) => takeRuns(r, rs, false, at, since, began);
        if (hist) {
          for (let page = hist.page; ; page++) {
            const got = await take(page, windowStart, hist.began);
            if (got.old || got.count < 100) { delete rs.hist; break; }
            rs.hist = { page: page + 1, began: hist.began };
            await save(r);
            if (over()) { overCut(); break; }
          }
        }
        // A run still queued or running that fell behind the overlap is read on its own until it settles.
        const unsettled = (await store.pool.query(
          `SELECT run_id FROM src_github.wf_run WHERE lower(repo) = $1 AND status <> 'completed' AND created_at_src >= $2 AND created_at_src < $3 ORDER BY created_at_src DESC LIMIT ${UNSETTLED_RUNS}`,
          [r.full.toLowerCase(), windowStart, iso(now - RUN_OVERLAP)])).rows as { run_id: string }[];
        for (const u of unsettled) {
          try { await put(WF_RUN, runRow(r.full, await gh.request(org, "GET", `/repos/${r.full}/actions/runs/${Number(u.run_id)}`, undefined, { deadline })), false); } catch (err) {
            if (limited(err) || signInChanged(err)) throw err;
            log?.warn({ repo: r.full, run: u.run_id, err: String(err).slice(0, 200) }, "src_github velocity: an unsettled workflow run couldn't be read");
          }
        }
      } catch (err) {
        if (signInChanged(err)) throw err;
        if (limited(err)) { cutPass("the rate reserve ended this pass"); return true; } // the REST reserve holds the Actions reads only: the GraphQL walks below go on
        log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: workflow runs of a repo can't be read (the GitHub App needs Actions read access); tried again in 6 hours");
        s.runs = { ...(s.runs ?? {}), blocked: iso(now) };
      }
      await save(r);
    });
    // 6. The details walk: comments, threads, files and the later timeline kinds of PRs read before they were part of a PR read.
    // A PR that can't be read whole is recorded by number and read again (its tries, then every 6 hours); `details_done` waits for those.
    await each(repos, async (r) => {
      const x = states.get(r.full)!.x!;
      const record = (key: string, error: string) => remember((x.unread ??= {}), key, error, { at: iso(now), history: true });
      const read = async (n: any, unread?: { text: string; fields: string[] }) => {
        const outcome = await writePr(r, n, true, { record, skip: unread ? refusedTables(unread.fields) : undefined, rows: prExtraRows, types: NEW_ITEM_TYPES, backfill: true });
        if (outcome === "ok" && !unread) delete x.unread?.[String(n.number)];
        else if (unread && outcome === "ok") record(String(n.number), unread.text);
      };
      const again = () => Object.entries(x.unread ?? {}).filter(([k, u]) => /^\d+$/.test(k) && retry(u, now)).slice(0, WALK_PAGE);
      /** One page of PRs by cursor: what it holds is written; a null node (it hides which PR) is recorded with its cursor so the page is read again, and a page read whole clears its records. */
      const readPage = async (after: string | null | undefined) => {
        const res = await gql(prxPage(r, after), true, true);
        if (res.data?.repository) answered.add(r.full);
        const conn = res.data?.repository?.pullRequests;
        const key = `page:${after ?? "start"}`;
        // A missing connection read nothing: recorded against this page's position (which is also what clears it once the page reads),
        // and the caller keeps the details window open instead of marking it done with no rows.
        if (!conn) {
          const tries = record(key, "no pullRequests connection");
          x.unread![key]!.after = after ?? null; // the position the page must be read from, kept on every re-record
          return { conn, old: false, exhausted: false, refused: true as const, key, tries };
        }
        const bad = pageErrors(res.errors).items;
        let old = false;
        let exhausted = false;
        let gap = false;
        for (const [i, n] of (conn?.nodes ?? []).entries()) {
          const unread = bad.get(i);
          if (!n) {
            record(`${key}#${i}`, unread?.text ?? "no content");
            x.unread![`${key}#${i}`]!.after = after ?? null;
            gap = true;
            continue;
          }
          if (unread && !unread.rowSafe) { record(String(n.number), unread.text); continue; }
          if (n.updatedAt && n.updatedAt < x.from) { old = true; continue; }
          // The pass's time ran out inside this page: the PRs not read yet go to the retry queue, so the page still counts and the walk moves on next pass.
          if (exhausted) { record(String(n.number), "the pass's time was used up"); continue; }
          try { await read(n, unread); } catch (err) {
            if (!usedUp(err)) throw err;
            exhausted = true;
            record(String(n.number), "the pass's time was used up");
          }
        }
        // The page's own refusal is done with as soon as its connection answers, whatever the page held: a null node keeps its own
        // record (with the position to replay), but leaving the whole-page one behind would reopen this page every pass.
        delete x.unread?.[key];
        if (!gap) for (const k of Object.keys(x.unread ?? {})) if (k.startsWith(`${key}#`)) delete x.unread![k];
        if (x.unread && !Object.keys(x.unread).length) delete x.unread;
        return { conn, old, exhausted, refused: false as const, key };
      };
      try {
        // A page kept for a later read can recover inside the same pass: the walk then resumes after it, so `details_done` is not
        // set while the pages after a recovered one were never read.
        for (;;) {
          for (;;) {
            // A page parked after its tries (see below) is read again once its wait has passed; the walk resumes from its end when it
            // reads, so the details after that page are not lost.
            if (x.done) {
              const parked = Object.entries(x.unread ?? {}).find(([k, u]) => !k.includes("#") && u.after !== undefined && retry(u, now));
              if (!parked) break;
              x.after = parked[1].after ?? null;
              x.done = false;
            }
            if (over()) { overCut(); return true; }
            const { conn, old, exhausted, refused, key, tries } = await readPage(x.after) as { conn: any; old: boolean; exhausted: boolean; refused: boolean; key: string; tries?: number };
            // A missing connection read nothing: it stays recorded at this page's position and this repo's details window stays open, but
            // the pass goes on to the other repos instead of abandoning them. Past its tries the page is parked with its position kept, so
            // the waited replay below reads it again rather than dropping it.
            if (refused) {
              x.unread![key]!.after = x.after ?? null;
              if ((tries ?? 0) >= UNREAD_TRIES) x.done = true;
              await save(r);
              break;
            }
            if (old || !conn?.pageInfo?.hasNextPage) x.done = true;
            else x.after = conn.pageInfo.endCursor;
            await save(r);
            if (exhausted) { budgetCut(); return true; }
          }
          // A page that held a null node is read again from its own cursor, once its wait has passed.
          const page = Object.entries(x.unread ?? {}).find(([, u]) => u.error && u.after !== undefined && retry(u, now));
          if (!page) break;
          if (over()) { overCut(); return true; }
          const replayed = await readPage(page[1].after);
          // A page still refused on this retry keeps the position it was read from, so it is not lost for good.
          if (replayed.refused) { x.unread![replayed.key]!.after = page[1].after ?? null; await save(r); break; }
          await save(r);
          // A recovered page that reaches past the window's start ends it, exactly as the main walk would: the pages after it hold
          // nothing newer, so walking them would read past `x.from`.
          if (replayed.old) { x.done = true; break; }
          // A recovered page with later ones resumes the walk from its end cursor instead of leaving them unread behind a done window.
          if (!replayed.conn?.pageInfo?.hasNextPage) break;
          x.after = replayed.conn.pageInfo.endCursor;
          x.done = false;
        }
        const retries = again();
        if (retries.length) {
          if (over()) { overCut(); return true; }
          const body = retries.map(([k], i) => `p${i}: pullRequest(number:${Number(k)}){...PRX}`).join(" ");
          const one = await gql(`query{ repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ ${body} } rateLimit{cost remaining} } ${PRX_FRAGMENT}`, true, true);
          if (one.data?.repository) answered.add(r.full);
          const bad = pageErrors(one.errors, PR_SUBPAGE, true).items;
          for (const [i, [k]] of retries.entries()) {
            const n = one.data?.repository?.[`p${i}`];
            const unread = bad.get(i);
            if (!n || (unread && !unread.rowSafe)) { record(k, unread?.text ?? "no content"); continue; }
            await read(n, unread);
          }
          await save(r);
        }
      } catch (err) {
        if (usedUp(err)) { budgetCut(); return true; }
        if (limited(err) || signInChanged(err)) throw err;
        log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: a details page failed");
        // The read started before the deadline and may fail only after it: that is the pass's time gone, not a refusal to record and
        // resume from, so the pass cuts (and the caller resumes at once) instead of reporting itself finished.
        if (over()) { overCut(); return true; }
        // A page refused whole (not the missing connection `readPage` records itself): recorded at its position and read again, exactly as
        // that branch would. Past its tries it is parked, so a page that never reads can't hold every pass unfinished.
        const key = `page:${x.after ?? "start"}`;
        const tries = record(key, String(err).slice(0, 200));
        x.unread![key]!.after = x.after ?? null;
        if (tries >= UNREAD_TRIES) x.done = true;
        await save(r);
      }
    });

    // 7. Commit stats (additions, deletions, files) of the commits read before they had them: the baseline window again, rows written as history.
    await each(repos, async (r) => {
      const s = states.get(r.full)!;
      // A window still recorded as refused has nothing to add stats to yet: the live walk reopens it first.
      if (!s.commits?.through || s.commits.unread?.["page:start"]) return;
      // A recorded refusal is read again after its wait; until then this walk stays done.
      if (s.cstats?.done && !(s.cstats.unread && now - Date.parse(s.cstats.unread.at) >= UNREAD_LATER)) return;
      const cs = (s.cstats ??= {});
      // A recorded refusal is read again from the window's start once its wait has passed.
      const retried = cs.unread;
      if (retried) { delete cs.unread; cs.done = false; delete cs.after; }
      let refused = retried?.tries ?? 0;
      let restarted = false;
      cs.since ??= iso(now - BASELINE_DAYS * DAY);
      for (;;) {
        try {
          for (;;) {
            if (over()) { overCut(); return true; }
            const stats = await gql(historyQuery(r, cs.since, cs.after ?? null), true);
            if (stats.data?.repository) answered.add(r.full);
            const hist = stats.data?.repository?.defaultBranchRef?.target?.history;
            for (const node of hist?.nodes ?? []) {
              let row;
              try { row = commitRow(r.full, node); } catch { continue; } // the live read of that commit logged it
              await put(COMMIT, row, true);
            }
            if (hist?.pageInfo?.hasNextPage && hist.pageInfo.endCursor) cs.after = hist.pageInfo.endCursor;
            else cs.done = true;
            await save(r);
            if (cs.done) break;
          }
        } catch (err) {
          if (limited(err) || signInChanged(err)) throw err;
          log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: the commit stats of a repo failed");
          refused++;
          // A cursor GitHub rejects would fail identically every pass: drop it and read the window from its start once.
          if (cs.after && rejectedCursor(err) && !restarted) { restarted = true; delete cs.after; cs.done = false; await save(r); continue; }
          // Stats are an enrichment of rows already read: a walk that keeps failing is recorded and marked done (the rows keep the
          // columns they have) so it can't hold every pass unfinished, and the recorded gap is read again after its wait.
          cs.unread = { at: iso(now), error: String(err).slice(0, 200), tries: refused };
          // A page part-way is retried at its cursor; the window's start, with no cursor to drop, is marked done after its tries so a
          // repo whose stats read is refused still baselines, and the recorded gap is read again once its wait has passed.
          if (!cs.after || refused >= UNREAD_TRIES) cs.done = true;
        }
        break;
      }
    });

    await readJobs();

  } catch (err) {
    if (signInChanged(err)) {
      cutPass("the GitHub sign-in changed and this pass stopped");
      log?.warn({ org, err: String(err).slice(0, 200) }, "src_github velocity: the GitHub sign-in changed during the pass; stopping rather than reading under the new account");
    } else if (limited(err)) {
      cutPass("the rate reserve ended this pass");
      log?.info({ org }, "src_github velocity: the rate reserve ended this pass; it resumes next time");
      await readJobs(); // REST has its own budget: a GraphQL limit doesn't hold the jobs back
    } else throw err;
  }

  for (const r of repos) {
    const s = states.get(r.full)!;
    // A listed repo GitHub says doesn't exist is marked missing: it doesn't count as fetched until a read of it succeeds again, and a
    // transient refusal never erases a baseline. The marker is cleared only by a successful read, never by a pass that simply made none
    // (a repo with no recent push and no replay due does no GraphQL read). A repo the listing still shows is kept, not dropped: a 404 to
    // GraphQL also means "private and not visible" (bpn-api reads this way and is alive), so deleting on it would lose a live repo.
    if (gone.has(r.full)) {
      if ((s.goneTries ?? 0) < GONE_TRIES) s.goneTries = (s.goneTries ?? 0) + 1;
      if (s.goneTries === GONE_TRIES) log?.warn({ org, repo: r.full }, "src_github velocity: a covered repo doesn't resolve to GraphQL; its place and baseline are kept, and it is retried");
      // `saveScope`'s third argument only ever sets the marker (the SDK keeps an existing one, so a place saved every pass never clears it):
      // a repo that was baselined and is now unreadable is cleared explicitly, so the scope agrees with the coverage row below it.
      await store.saveScope(scopeOf(r), JSON.stringify(s), false);
      await store.pool.query(`UPDATE src_github.scope SET baselined_at = NULL, updated_at = now() WHERE scope = $1`, [scopeOf(r)]);
      await put(COVERAGE, { repo: r.full, default_branch: r.branch, pushed_at: r.pushed, prs_from: s.prs?.from ?? null, prs_done: !!s.prs?.done, commits_through: s.commits?.through ?? null,
        releases_through: s.releases?.through ?? null, deployments_through: s.deployments?.through ?? null, baselined: false,
        prs_read: s.reads?.prs ?? null, commits_read: s.reads?.commits ?? null }, false);
    } else {
      // Only a read that answers clears the marker: a pass where the repo's place was simply still current read nothing, and a repo
      // that is still inaccessible must not count as fetched until GitHub answers for it again.
      if (answered.has(r.full)) delete s.goneTries;
      await save(r);
    }
  }
  const live = repos.filter((r) => states.has(r.full));
  // A repo this pass answered "no such repository" for (or a previous one, still marked missing) is not fetched, whatever its kept
  // cursors say: monitoring must see the gap, not a repo counted as read when no read of it answered.
  const fetched = (r: Repo) => !gone.has(r.full) && !states.get(r.full)!.goneTries && !!baselined(states.get(r.full)!);
  if (o.pass) Object.assign(o.pass, { total: live.length, fetched: live.filter(fetched).length, finished: !cut, ...(cut && timedOut ? { timedOut } : {}), ...(cut ? { detail: (cutWhy ?? "the pass stopped early").slice(0, 200) } : {}) });
  log?.info({ org, repos: live.length, rows: written, baselined: live.filter(fetched).length }, "src_github velocity pass done");
  return written;
}
