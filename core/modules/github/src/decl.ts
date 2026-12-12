import { type SourceDecl, type Table } from "@aidenhq/core-sdk";
import { OVERLAP_MS } from "./api.ts";
import { VIEWS } from "./views.ts";

// src_github's tables, as the legacy DDL declares them (modules/github/connections/github-mcp/src/{sources,velocity}.ts at
// df9722227): the same names, columns and types. The host adds workspace_id, baseline, first_seen_at, ingested_at, seq and
// the `change` table; the per-schema `scope` table is gone (cursors live in core.source_scopes).
const t = (name: string, key: string[], cols: Record<string, string>, more: Partial<Table> = {}): Table => ({ name, key, cols, tracked: [], ...more });

export const ISSUE = t(
  "issue",
  ["repo", "number"],
  {
    repo: "text", number: "integer", kind: "text", title: "text", body: "text", body_truncated: "boolean", state: "text", draft: "boolean",
    author: "text", assignees: "text[]", labels: "text[]", milestone: "text", url: "text", created_at_src: "timestamptz", closed_at: "timestamptz",
    merged_at: "timestamptz", source_updated_at: "timestamptz",
  },
  { tracked: ["title", "state", "draft", "assignees", "labels", "milestone", "closed_at", "merged_at"], scope: "repo", url: "url", search: ["title", "body"] },
);
export const PROJECT = t(
  "project",
  ["project"],
  { project: "text", org: "text", number: "integer", title: "text", url: "text", closed: "boolean", source_updated_at: "timestamptz" },
  { tracked: ["title", "closed"], scope: "project", url: "url" },
);
export const ITEM = t(
  "project_item",
  ["project", "item_id"],
  {
    project: "text", item_id: "text", content_type: "text", title: "text", url: "text", repo: "text", number: "integer", state: "text",
    assignees: "text[]", labels: "text[]", fields: "jsonb", archived: "boolean", removed: "boolean", source_updated_at: "timestamptz",
  },
  { tracked: ["title", "state", "assignees", "fields", "archived", "removed"], scope: "project", url: "url", search: ["title"] },
);
export const USERS = t("users", ["user_id"], { user_id: "text", handle: "text", display_name: "text", email: "text", is_bot: "boolean" }, { open: true });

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
export const RELEASE = t("gh_release", ["repo", "release_id"], {
  repo: "text", release_id: "text", tag: "text", name: "text", draft: "boolean", prerelease: "boolean", target_sha: "text", created_at_src: "timestamptz", published_at: "timestamptz", url: "text",
});
const DEPLOYMENT = t("deployment", ["repo", "deployment_id"], { repo: "text", deployment_id: "text", environment: "text", sha: "text", created_at_src: "timestamptz", state: "text", state_at: "timestamptz" });
export const COMMIT = t("repo_commit", ["repo", "sha"], {
  repo: "text", sha: "text", author_login: "text", author_email: "text", authored_at: "timestamptz", committed_at: "timestamptz", pr_number: "integer", is_revert: "boolean", message_line: "text", ai_tools: "text[]",
  additions: "integer", deletions: "integer", changed_files: "integer",
});
const PR_COMMENT = t("pr_comment", ["repo", "comment_id"], {
  repo: "text", pr_number: "integer", comment_id: "text", kind: "text", review_id: "text", author: "text", author_type: "text", path: "text", in_reply_to: "text", thread_id: "text", created_at_src: "timestamptz",
});
const PR_THREAD = t("pr_thread", ["repo", "thread_id"], { repo: "text", pr_number: "integer", thread_id: "text", is_resolved: "boolean", resolved_by: "text", is_outdated: "boolean", path: "text", comment_count: "integer" });
const PR_FILE = t("pr_file", ["repo", "pr_number", "path"], { repo: "text", pr_number: "integer", path: "text", additions: "integer", deletions: "integer", status: "text", previous_path: "text", head_sha: "text" });
const WF_RUN = t("wf_run", ["repo", "run_id"], {
  repo: "text", run_id: "text", workflow: "text", event: "text", head_sha: "text", head_branch: "text", pr_numbers: "integer[]", run_attempt: "integer", status: "text", conclusion: "text",
  created_at_src: "timestamptz", run_started_at: "timestamptz", updated_at_src: "timestamptz", jobs_attempt: "integer",
});
const WF_JOB = t("wf_job", ["repo", "job_id"], {
  repo: "text", job_id: "text", run_id: "text", run_attempt: "integer", name: "text", status: "text", conclusion: "text", created_at_src: "timestamptz", started_at: "timestamptz", completed_at: "timestamptz", runner_name: "text",
});
const COVERAGE = t("coverage_repo", ["repo"], {
  repo: "text", default_branch: "text", pushed_at: "timestamptz", prs_from: "timestamptz", prs_done: "boolean", commits_through: "timestamptz", releases_through: "timestamptz", deployments_through: "timestamptz", baselined: "boolean",
  details_done: "boolean", runs_through: "timestamptz", prs_read: "text", commits_read: "text",
});

const TABLES: Table[] = [ISSUE, PROJECT, ITEM, USERS, PR_STAT, PR_REVIEW, PR_EVENT, CI_CHECK, RELEASE, DEPLOYMENT, COMMIT, PR_COMMENT, PR_THREAD, PR_FILE, WF_RUN, WF_JOB, COVERAGE];

// Org syncs and velocity walks are time cursors that re-read two hours behind their newest item (search and list endpoints
// show an item late); the feed's scopes carry token cursors of ETags.
// The people the `emails` scope reads a pass (emails.ts).
export const EMAILS_BATCH = 40;

export const DECL: SourceDecl = {
  name: "github",
  tables: TABLES,
  views: VIEWS,
  cursor: "time",
  overlapMs: OVERLAP_MS,
  historyDays: 30,
  everyMs: 15 * 60_000,
  reads: {
    // Each covered repo's last activity, by the newest time on anything the warehouse holds of it, and whether its first baseline is
    // in: the cadence its scope is declared at (source.ts `cadenceOf`).
    activity: `SELECT c.repo, coalesce(c.baselined, false) AS baselined, greatest(i.t, p.t, k.t, r.t, d.t, w.t) AS last_at FROM src_github.coverage_repo c
      LEFT JOIN (SELECT lower(repo) AS repo, max(source_updated_at) AS t FROM src_github.issue WHERE workspace_id = $1 GROUP BY 1) i ON i.repo = lower(c.repo)
      LEFT JOIN (SELECT lower(repo) AS repo, max(source_updated_at) AS t FROM src_github.pr_stat WHERE workspace_id = $1 GROUP BY 1) p ON p.repo = lower(c.repo)
      LEFT JOIN (SELECT lower(repo) AS repo, max(committed_at) AS t FROM src_github.repo_commit WHERE workspace_id = $1 GROUP BY 1) k ON k.repo = lower(c.repo)
      LEFT JOIN (SELECT lower(repo) AS repo, max(greatest(created_at_src, published_at)) AS t FROM src_github.gh_release WHERE workspace_id = $1 GROUP BY 1) r ON r.repo = lower(c.repo)
      LEFT JOIN (SELECT lower(repo) AS repo, max(greatest(created_at_src, state_at)) AS t FROM src_github.deployment WHERE workspace_id = $1 GROUP BY 1) d ON d.repo = lower(c.repo)
      LEFT JOIN (SELECT lower(repo) AS repo, max(greatest(run_started_at, updated_at_src)) AS t FROM src_github.wf_run WHERE workspace_id = $1 GROUP BY 1) w ON w.repo = lower(c.repo)
      WHERE c.workspace_id = $1`,
    // The `emails` scope's next batch (emails.ts).
    no_email: `SELECT user_id, handle FROM src_github.users WHERE workspace_id = $1 AND email IS NULL AND NOT coalesce(is_bot, false) AND handle IS NOT NULL AND user_id ~ '^[0-9]+$' AND user_id::bigint > $2::bigint ORDER BY user_id::bigint LIMIT ${EMAILS_BATCH}`,
    // The attempt whose jobs are stored, of each listed run (velocity.ts reads a completed attempt's jobs once).
    jobs_read: "SELECT run_id, jobs_attempt FROM src_github.wf_run WHERE workspace_id = $1 AND repo = $2 AND run_id = ANY($3::text[]) AND jobs_attempt IS NOT NULL",
  },
};
