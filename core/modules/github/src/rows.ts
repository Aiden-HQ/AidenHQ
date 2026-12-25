import { capText, type Json } from "@aidenhq/core-sdk";
import { aiTools } from "./ai-markers.ts";
import { dig, flag, isRec, list, lower, numOrNull, sorted, str, strOrNull, type Row } from "./json.ts";

// The mapping functions, read through typed accessors instead
// of `any`. A row names its table.
export type Out = { table: string; row: Row };

const logins = (xs: unknown): string[] => sorted(list(xs).flatMap((u) => (str(dig(u, "login")) ? [str(dig(u, "login"))] : [])));

// A board's canonical key: GitHub org logins ignore case, the board number keeps its own.
export const projectKey = (org: string, number: number | string): string => `${org.toLowerCase()}/${number}`;

// An issue or pull request as the REST search lists it.
export function issueRow(i: unknown): Row {
  const repo = (str(dig(i, "repository_url")).split("/repos/")[1] ?? "").toLowerCase();
  const b = capText(strOrNull(dig(i, "body")));
  return {
    repo, number: numOrNull(dig(i, "number")), kind: dig(i, "pull_request") ? "pr" : "issue", title: capText(str(dig(i, "title"))).text, body: b.text, body_truncated: b.truncated, state: strOrNull(dig(i, "state")),
    draft: flag(dig(i, "draft")), author: strOrNull(dig(i, "user", "login")), assignees: logins(dig(i, "assignees")), labels: sorted(list(dig(i, "labels")).map((l) => str(dig(l, "name")))),
    milestone: strOrNull(dig(i, "milestone", "title")), url: strOrNull(dig(i, "html_url")), created_at_src: strOrNull(dig(i, "created_at")), closed_at: strOrNull(dig(i, "closed_at")),
    merged_at: strOrNull(dig(i, "pull_request", "merged_at")), source_updated_at: strOrNull(dig(i, "updated_at")),
  };
}
// The people a search item names (its author and assignees that carry an id).
export function issuePeople(i: unknown): Row[] {
  return [dig(i, "user"), ...list(dig(i, "assignees"))].filter((u) => dig(u, "id") !== undefined && dig(u, "id") !== null && dig(u, "id") !== "").map((u) => ({ user_id: str(dig(u, "id")), handle: strOrNull(dig(u, "login")), is_bot: dig(u, "type") === "Bot" }));
}

// A Projects (v2) item with its field values. `refused`: the content was refused (an org the sign-in can't read), so only the
// board's own columns are written and the stored content stays.
export function itemRow(project: string, n: unknown, refused = false): Row {
  const fields: Record<string, Json> = {};
  for (const v of list(dig(n, "fieldValues", "nodes"))) {
    const name = str(dig(v, "field", "name"));
    if (!name) continue;
    const kind = str(dig(v, "__typename"));
    if (kind.includes("Iteration")) fields[name] = { title: strOrNull(dig(v, "title")), start: strOrNull(dig(v, "startDate")) };
    else fields[name] = jsonOf(dig(v, "name") ?? dig(v, "date") ?? capText(strOrNull(dig(v, "text"))).text ?? dig(v, "number") ?? null);
  }
  const base = { project, item_id: str(dig(n, "id")), fields, archived: flag(dig(n, "isArchived")), removed: false, source_updated_at: strOrNull(dig(n, "updatedAt")) };
  if (refused) return base;
  const c = dig(n, "content");
  return {
    project, item_id: base.item_id, content_type: strOrNull(dig(c, "__typename")), title: capText(strOrNull(dig(c, "title"))).text, url: strOrNull(dig(c, "url")), repo: lower(dig(c, "repository", "nameWithOwner")),
    number: numOrNull(dig(c, "number")), state: strOrNull(dig(c, "state")), assignees: logins(dig(c, "assignees", "nodes")), labels: sorted(list(dig(c, "labels", "nodes")).map((l) => str(dig(l, "name")))),
    fields, archived: base.archived, removed: false, source_updated_at: base.source_updated_at,
  };
}
export const isContentRefusal = (e: unknown): boolean => dig(e, "type") === "FORBIDDEN" && Array.isArray(dig(e, "path")) && dig(e, "path", list(dig(e, "path")).length - 1) === "content";

const jsonOf = (v: unknown): Json => {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  return null;
};

// ---- Velocity: one pull request's rows (reviews, timeline, size, the head's checks, comments, threads, files).
const EVENT_KINDS: Record<string, string> = {
  ReviewRequestedEvent: "review_requested", ReadyForReviewEvent: "ready_for_review", ConvertToDraftEvent: "convert_to_draft", MergedEvent: "merged", ClosedEvent: "closed", ReopenedEvent: "reopened",
  HeadRefForcePushedEvent: "head_ref_force_pushed", LabeledEvent: "labeled", UnlabeledEvent: "unlabeled", ReviewDismissedEvent: "review_dismissed", AddedToMergeQueueEvent: "added_to_merge_queue",
  RemovedFromMergeQueueEvent: "removed_from_merge_queue", AutoMergeEnabledEvent: "auto_merge_enabled", BaseRefChangedEvent: "base_ref_changed", AssignedEvent: "assigned",
};
/** What an event is about: a reviewer, a label, the dismissed review's author, an assignee, the pushed-to commit, or a changed base. */
const eventSubject = (e: unknown): string | null => {
  const direct = dig(e, "requestedReviewer", "login") ?? dig(e, "requestedReviewer", "slug") ?? dig(e, "label", "name") ?? dig(e, "review", "author", "login") ?? dig(e, "assignee", "login") ?? dig(e, "afterCommit", "oid");
  if (direct !== undefined && direct !== null) return str(direct);
  const prev = dig(e, "previousRefName");
  const cur = dig(e, "currentRefName");
  return prev && cur ? `${str(prev)}->${str(cur)}` : null;
};
function timelineRows(repo: string, number: number, n: unknown, out: Out[]) {
  for (const e of list(dig(n, "timelineItems", "nodes"))) {
    const kind = EVENT_KINDS[str(dig(e, "__typename"))];
    if (!kind || !str(dig(e, "id")) || !str(dig(e, "createdAt"))) continue;
    out.push({ table: "pr_event", row: { repo, pr_number: number, event_id: str(dig(e, "id")), kind, actor: strOrNull(dig(e, "actor", "login")), subject: eventSubject(e), at: str(dig(e, "createdAt")) } });
  }
}
const personType = (a: unknown): string | null => (a ? (dig(a, "__typename") === "Bot" || /\[bot\]$/.test(str(dig(a, "login"))) ? "Bot" : "User") : null);
/** GraphQL's changeType in REST's words (a copy or a mode change counts as modified). */
const FILE_STATUS: Record<string, string> = { ADDED: "added", DELETED: "removed", RENAMED: "renamed", MODIFIED: "modified", CHANGED: "modified", COPIED: "modified" };

/** Comment, thread and file rows of a PR node (no bodies). */
function detailRows(repo: string, n: unknown, out: Out[]) {
  const number = Number(dig(n, "number"));
  for (const c of list(dig(n, "comments", "nodes"))) {
    if (!str(dig(c, "id")) || !str(dig(c, "createdAt"))) continue;
    out.push({ table: "pr_comment", row: { repo, pr_number: number, comment_id: str(dig(c, "id")), kind: "issue", review_id: null, author: strOrNull(dig(c, "author", "login")), author_type: personType(dig(c, "author")), path: null, in_reply_to: null, thread_id: null, created_at_src: str(dig(c, "createdAt")) } });
  }
  for (const th of list(dig(n, "reviewThreads", "nodes"))) {
    if (!str(dig(th, "id"))) continue;
    out.push({ table: "pr_thread", row: { repo, pr_number: number, thread_id: str(dig(th, "id")), is_resolved: flag(dig(th, "isResolved")), resolved_by: strOrNull(dig(th, "resolvedBy", "login")), is_outdated: flag(dig(th, "isOutdated")), path: strOrNull(dig(th, "path")), comment_count: numOrNull(dig(th, "comments", "totalCount")) } });
    for (const c of list(dig(th, "comments", "nodes"))) {
      if (!str(dig(c, "id")) || !str(dig(c, "createdAt"))) continue;
      out.push({
        table: "pr_comment",
        row: { repo, pr_number: number, comment_id: str(dig(c, "id")), kind: "review", review_id: strOrNull(dig(c, "pullRequestReview", "id")), author: strOrNull(dig(c, "author", "login")), author_type: personType(dig(c, "author")), path: strOrNull(dig(c, "path")) ?? strOrNull(dig(th, "path")), in_reply_to: strOrNull(dig(c, "replyTo", "id")), thread_id: str(dig(th, "id")), created_at_src: str(dig(c, "createdAt")) },
      });
    }
  }
  for (const f of list(dig(n, "files", "nodes"))) {
    if (!str(dig(f, "path"))) continue;
    out.push({ table: "pr_file", row: { repo, pr_number: number, path: str(dig(f, "path")), additions: numOrNull(dig(f, "additions")), deletions: numOrNull(dig(f, "deletions")), status: FILE_STATUS[str(dig(f, "changeType"))] ?? lower(dig(f, "changeType")), previous_path: null, head_sha: strOrNull(dig(n, "headRefOid")) } });
  }
}

/** One pull request's rows: pure, so a malformed one throws before any of it is written. Timestamps are GitHub's. */
export function prRows(repo: string, n: unknown): Out[] {
  const number = dig(n, "number");
  if (typeof number !== "number" || !Number.isInteger(number) || !dig(n, "updatedAt") || !dig(n, "createdAt")) throw new Error("malformed pull request");
  const out: Out[] = [];
  const person = (a: unknown) => {
    if (dig(a, "databaseId")) out.push({ table: "users", row: { user_id: str(dig(a, "databaseId")), handle: strOrNull(dig(a, "login")), is_bot: dig(a, "__typename") === "Bot" } });
    return strOrNull(dig(a, "login"));
  };
  const head = dig(n, "hc", "nodes", 0, "commit");
  const first = dig(n, "fc", "nodes", 0, "commit");
  out.push({
    table: "pr_stat",
    row: {
      repo, pr_number: number, url: strOrNull(dig(n, "url")), title: capText(strOrNull(dig(n, "title")), 400).text, labels: sorted(list(dig(n, "labels", "nodes")).map((l) => str(dig(l, "name"))).filter(Boolean)), author: person(dig(n, "author")),
      state: lower(dig(n, "state")), draft: flag(dig(n, "isDraft")), created_at_src: str(dig(n, "createdAt")), merged_at: strOrNull(dig(n, "mergedAt")), closed_at: strOrNull(dig(n, "closedAt")), merged_by: strOrNull(dig(n, "mergedBy", "login")),
      additions: numOrNull(dig(n, "additions")), deletions: numOrNull(dig(n, "deletions")), changed_files: numOrNull(dig(n, "changedFiles")), commit_count: numOrNull(dig(n, "fc", "totalCount")),
      first_commit_authored_at: strOrNull(dig(first, "authoredDate")), first_commit_committed_at: strOrNull(dig(first, "committedDate")), head_sha: strOrNull(dig(n, "headRefOid")) ?? strOrNull(dig(head, "oid")),
      base_ref: strOrNull(dig(n, "baseRefName")), merge_commit_sha: strOrNull(dig(n, "mergeCommit", "oid")), source_updated_at: str(dig(n, "updatedAt")),
      author_type: personType(dig(n, "author")), ai_tools: aiTools(strOrNull(dig(n, "body"))),
    },
  });
  for (const r of list(dig(n, "reviews", "nodes"))) {
    // A pending review isn't submitted yet.
    if (!str(dig(r, "id")) || !str(dig(r, "submittedAt"))) continue;
    out.push({ table: "pr_review", row: { repo, pr_number: number, review_id: str(dig(r, "id")), reviewer: person(dig(r, "author")), state: lower(dig(r, "state")), submitted_at: str(dig(r, "submittedAt")), commit_sha: strOrNull(dig(r, "commit", "oid")) } });
  }
  timelineRows(repo, number, n, out);
  detailRows(repo, n, out);
  const sha = strOrNull(dig(head, "oid")) ?? strOrNull(dig(n, "headRefOid"));
  for (const c of list(dig(head, "statusCheckRollup", "contexts", "nodes"))) {
    if (!sha || !c) continue;
    if (dig(c, "__typename") === "CheckRun" && dig(c, "id")) {
      out.push({
        table: "ci_check",
        row: { repo, head_sha: sha, check_id: `run:${str(dig(c, "id"))}`, pr_number: number, kind: "check_run", name: strOrNull(dig(c, "name")), app: strOrNull(dig(c, "checkSuite", "app", "name")), status: lower(dig(c, "status")), conclusion: lower(dig(c, "conclusion")), started_at: strOrNull(dig(c, "startedAt")), completed_at: strOrNull(dig(c, "completedAt")) },
      });
    } else if (dig(c, "__typename") === "StatusContext" && dig(c, "context")) {
      const state = dig(c, "state");
      const pending = state === "PENDING" || state === "EXPECTED";
      out.push({
        table: "ci_check",
        row: { repo, head_sha: sha, check_id: `status:${str(dig(c, "context"))}`, pr_number: number, kind: "status", name: str(dig(c, "context")), app: null, status: pending ? "pending" : "completed", conclusion: lower(state), started_at: null, completed_at: pending ? null : strOrNull(dig(c, "createdAt")) },
      });
    }
  }
  return out;
}

// The sub-lists of a PR node that were read whole (no further page): only those may remove rows GitHub no longer lists.
export function wholeLists(n: unknown): { comments: boolean; files: boolean } {
  const whole = (path: string) => isRec(dig(n, path)) && dig(n, path, "pageInfo", "hasNextPage") === false;
  // GitHub lists at most 3,000 files and then says there are no more: a list shorter than the PR's file count was cut.
  const size = dig(n, "changedFiles");
  const all = typeof size !== "number" || list(dig(n, "files", "nodes")).length >= size;
  return { comments: whole("comments") && whole("reviewThreads"), files: whole("files") && all };
}

// ---- Velocity: default-branch commits, releases and deployments.
export const realEmail = (e: unknown): string | null => (typeof e === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && !/no-?reply/i.test(e) ? e.toLowerCase() : null);

export function commitRow(repo: string, c: unknown): Row {
  if (!str(dig(c, "oid")) || !str(dig(c, "committedDate"))) throw new Error("malformed commit");
  const message = str(dig(c, "message"));
  return {
    repo, sha: str(dig(c, "oid")), author_login: strOrNull(dig(c, "author", "user", "login")), author_email: realEmail(dig(c, "author", "email")), authored_at: strOrNull(dig(c, "authoredDate")), committed_at: str(dig(c, "committedDate")),
    pr_number: numOrNull(dig(c, "associatedPullRequests", "nodes", 0, "number")), is_revert: /^Revert "/.test(message) || /This reverts commit/.test(message),
    message_line: capText(strOrNull(dig(c, "messageHeadline")) ?? message.split("\n")[0] ?? null, 400).text, ai_tools: aiTools(message),
    additions: numOrNull(dig(c, "additions")), deletions: numOrNull(dig(c, "deletions")), changed_files: numOrNull(dig(c, "changedFilesIfAvailable")),
  };
}
export function releaseRow(repo: string, r: unknown): Row {
  if (!str(dig(r, "id")) || !str(dig(r, "createdAt"))) throw new Error("malformed release");
  return {
    repo, release_id: str(dig(r, "id")), tag: strOrNull(dig(r, "tagName")), name: capText(strOrNull(dig(r, "name")), 400).text, draft: flag(dig(r, "isDraft")), prerelease: flag(dig(r, "isPrerelease")), target_sha: strOrNull(dig(r, "tagCommit", "oid")),
    created_at_src: str(dig(r, "createdAt")), published_at: strOrNull(dig(r, "publishedAt")), url: strOrNull(dig(r, "url")),
  };
}
export function deploymentRow(repo: string, d: unknown): Row {
  if (!str(dig(d, "id")) || !str(dig(d, "createdAt"))) throw new Error("malformed deployment");
  return { repo, deployment_id: str(dig(d, "id")), environment: strOrNull(dig(d, "environment")), sha: strOrNull(dig(d, "commit", "oid")), created_at_src: str(dig(d, "createdAt")), state: lower(dig(d, "latestStatus", "state")), state_at: strOrNull(dig(d, "latestStatus", "createdAt")) };
}

// ---- Velocity: workflow runs and their jobs.
export function runRow(repo: string, r: unknown): Row {
  if (!dig(r, "id") || !str(dig(r, "created_at"))) throw new Error("malformed workflow run");
  const prs = list(dig(r, "pull_requests")).map((p) => dig(p, "number")).filter((n): n is number => typeof n === "number" && Number.isInteger(n)).sort((a, b) => a - b);
  return {
    repo, run_id: str(dig(r, "id")), workflow: capText(strOrNull(dig(r, "name")), 200).text, event: strOrNull(dig(r, "event")), head_sha: strOrNull(dig(r, "head_sha")), head_branch: strOrNull(dig(r, "head_branch")),
    pr_numbers: prs, run_attempt: numOrNull(dig(r, "run_attempt")) ?? 1, status: strOrNull(dig(r, "status")), conclusion: strOrNull(dig(r, "conclusion")),
    created_at_src: str(dig(r, "created_at")), run_started_at: strOrNull(dig(r, "run_started_at")), updated_at_src: strOrNull(dig(r, "updated_at")),
  };
}
export function jobRow(repo: string, run: { run_id: string; run_attempt: number }, j: unknown): Row {
  return {
    repo, job_id: str(dig(j, "id")), run_id: run.run_id, run_attempt: numOrNull(dig(j, "run_attempt")) ?? run.run_attempt, name: capText(strOrNull(dig(j, "name")), 200).text, status: strOrNull(dig(j, "status")), conclusion: strOrNull(dig(j, "conclusion")),
    created_at_src: strOrNull(dig(j, "created_at")), started_at: strOrNull(dig(j, "started_at")), completed_at: strOrNull(dig(j, "completed_at")), runner_name: strOrNull(dig(j, "runner_name")),
  };
}
