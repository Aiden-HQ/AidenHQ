import type { Expected } from "./source-suite.ts";

// What the github scenario leaves (modules/github/test/source.test.ts: an org `o` with issues, pull requests and a Projects board,
// and the repo `o/r` with 365 days of pull requests, commits, releases, deployments and workflow runs; connect, then the board loses
// one item and two hours pass): each table's row count and its rows that must be among them, then every event it raises. Written
// from the vendor's own answers (tapes/org.input.json, velocity.input.json, runs.input.json), never from the declaration.
// The org's items are issue 1 and pull request 2 (both of o/r), an old closed issue 3 of o/s and pull request 4 (merged 11-28); the repo's
// pull request 5 is merged (4 commits, 3 files plus a removed one) and 6 is a draft by a bot. The five workflow runs: 1005 is older than
// the 147 days the walk lists, so four are kept; jobs are read only for run 1001 (completed, default branch, last 30 days).
export const github: Expected = {
  rows: {
    issue: { n: 4, has: [
      {"repo": "o/s", "number": 3, "kind": "issue", "title": "Old thing", "body": null, "body_truncated": false, "state": "closed", "draft": false, "author": "dev", "assignees": [], "labels": ["wontfix"], "milestone": null, "url": "https://github.com/o/s/issues/3", "created_at_src": "2026-11-10T10:00:00.000Z", "closed_at": "2026-11-12T09:00:00.000Z", "merged_at": null, "source_updated_at": "2026-11-12T09:00:00.000Z"},
      {"repo": "o/r", "number": 1, "kind": "issue", "title": "Crash on start", "body": "It crashes.", "body_truncated": false, "state": "open", "draft": false, "author": "dev", "assignees": ["dev", "lead"], "labels": ["bug", "p1"], "milestone": "v2", "url": "https://github.com/o/r/issues/1", "created_at_src": "2026-11-20T10:00:00.000Z", "closed_at": null, "merged_at": null, "source_updated_at": "2026-11-25T09:00:00.000Z"},
      {"repo": "o/r", "number": 2, "kind": "pr", "title": "Add retries", "body": "Retry the call.\n\nCo-authored-by: Claude <noreply@anthropic.com>", "body_truncated": false, "state": "open", "draft": true, "author": "ci-bot[bot]", "assignees": [], "labels": [], "milestone": null, "url": "https://github.com/o/r/pull/2", "created_at_src": "2026-11-21T10:00:00.000Z", "closed_at": null, "merged_at": null, "source_updated_at": "2026-11-26T09:00:00.000Z"},
      {"repo": "o/r", "number": 4, "kind": "pr", "title": "Merged work", "body": "done", "body_truncated": false, "state": "closed", "draft": false, "author": "lead", "assignees": [], "labels": [], "milestone": null, "url": "https://github.com/o/r/pull/4", "created_at_src": "2026-11-27T10:00:00.000Z", "closed_at": "2026-11-28T08:00:00.000Z", "merged_at": "2026-11-28T08:00:00.000Z", "source_updated_at": "2026-11-28T08:00:00.000Z"},
    ] },
    project: { n: 1, has: [
      {"project": "o/1", "org": "o", "number": 1, "title": "Roadmap", "url": "https://github.com/orgs/o/projects/1", "closed": false, "source_updated_at": "2026-11-29T09:00:00.000Z"},
    ] },
    // PVTI_3 left the board between the passes: removed, not deleted.
    project_item: { n: 3, has: [
      {"project": "o/1", "item_id": "PVTI_1", "content_type": "Issue", "title": "Crash on start", "url": "https://github.com/o/r/issues/1", "repo": "o/r", "number": 1, "state": "OPEN", "assignees": ["dev"], "labels": ["bug", "p1"], "fields": {"Status": "Doing", "Iteration": {"title": "Sprint 4", "start": "2026-11-24"}, "Target": "2026-12-05", "Notes": "needs design", "Points": 3}, "archived": false, "removed": false, "source_updated_at": "2026-11-29T09:00:00.000Z"},
      {"project": "o/1", "item_id": "PVTI_2", "content_type": "PullRequest", "title": "Add retries", "url": "https://github.com/o/r/pull/2", "repo": "o/r", "number": 2, "state": "OPEN", "assignees": [], "labels": [], "fields": {}, "archived": true, "removed": false, "source_updated_at": "2026-11-27T09:00:00.000Z"},
      {"project": "o/1", "item_id": "PVTI_3", "content_type": "DraftIssue", "title": "Idea", "url": null, "repo": null, "number": null, "state": null, "assignees": [], "labels": [], "fields": {"Status": "Todo"}, "archived": false, "removed": true, "source_updated_at": "2026-11-27T10:00:00.000Z"},
    ] },
    users: { n: 4, has: [
      {"user_id": "11", "handle": "dev", "display_name": null, "email": null, "is_bot": false},
      {"user_id": "12", "handle": "ci-bot[bot]", "display_name": null, "email": null, "is_bot": true},
      {"user_id": "13", "handle": "lead", "display_name": null, "email": null, "is_bot": false},
      {"user_id": "14", "handle": "review-bot[bot]", "display_name": null, "email": null, "is_bot": true},
    ] },
    pr_stat: { n: 2, has: [
      {"repo": "o/r", "pr_number": 5, "url": "https://github.com/o/r/pull/5", "title": "Speed up the cache", "labels": ["backend", "perf"], "author": "dev", "state": "merged", "draft": false, "created_at_src": "2026-11-26T09:00:00.000Z", "merged_at": "2026-11-28T11:00:00.000Z", "closed_at": "2026-11-28T11:00:00.000Z", "merged_by": "lead", "additions": 120, "deletions": 30, "changed_files": 3, "commit_count": 4, "first_commit_authored_at": "2026-11-25T18:00:00.000Z", "first_commit_committed_at": "2026-11-25T18:05:00.000Z", "head_sha": "1".repeat(40), "base_ref": "main", "merge_commit_sha": "2".repeat(40), "source_updated_at": "2026-11-28T12:00:00.000Z", "author_type": "User", "ai_tools": ["claude"]},
      {"repo": "o/r", "pr_number": 6, "url": "https://github.com/o/r/pull/6", "title": "Draft idea", "labels": [], "author": "ci-bot[bot]", "state": "open", "draft": true, "created_at_src": "2026-11-29T09:00:00.000Z", "merged_at": null, "closed_at": null, "merged_by": null, "additions": 1, "deletions": 0, "changed_files": 1, "commit_count": 1, "first_commit_authored_at": "2026-11-29T08:00:00.000Z", "first_commit_committed_at": "2026-11-29T08:00:00.000Z", "head_sha": "3".repeat(40), "base_ref": "main", "merge_commit_sha": null, "source_updated_at": "2026-11-29T09:30:00.000Z", "author_type": "Bot", "ai_tools": []},
    ] },
    // The pending review PRR_2 is never written: it was not submitted.
    pr_review: { n: 2, has: [
      {"repo": "o/r", "pr_number": 5, "review_id": "PRR_1", "reviewer": "lead", "state": "approved", "submitted_at": "2026-11-27T09:00:00.000Z", "commit_sha": "1".repeat(40)},
      {"repo": "o/r", "pr_number": 5, "review_id": "PRR_3", "reviewer": "review-bot[bot]", "state": "commented", "submitted_at": "2026-11-27T10:00:00.000Z", "commit_sha": null},
    ] },
    // Ten of the timeline's eleven items are events; the subscription is not one.
    pr_event: { n: 10, has: [
      {"repo": "o/r", "pr_number": 5, "event_id": "RRE_1", "kind": "review_requested", "actor": "dev", "subject": "lead", "at": "2026-11-27T11:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "event_id": "RRE_2", "kind": "review_requested", "actor": "dev", "subject": "core", "at": "2026-11-27T11:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "event_id": "HRF_1", "kind": "head_ref_force_pushed", "actor": "dev", "subject": "1".repeat(40), "at": "2026-11-27T11:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "event_id": "BRC_1", "kind": "base_ref_changed", "actor": "dev", "subject": "dev->main", "at": "2026-11-27T11:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "event_id": "RFR_1", "kind": "ready_for_review", "actor": "dev", "subject": null, "at": "2026-11-27T11:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "event_id": "ME_1", "kind": "merged", "actor": "dev", "subject": null, "at": "2026-11-27T11:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "event_id": "CE_1", "kind": "closed", "actor": "dev", "subject": null, "at": "2026-11-27T11:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "event_id": "LE_1", "kind": "labeled", "actor": "dev", "subject": "perf", "at": "2026-11-27T11:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "event_id": "RDE_1", "kind": "review_dismissed", "actor": "dev", "subject": "lead", "at": "2026-11-27T11:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "event_id": "AE_1", "kind": "assigned", "actor": "dev", "subject": "lead", "at": "2026-11-27T11:00:00.000Z"},
    ] },
    pr_comment: { n: 4, has: [
      {"repo": "o/r", "pr_number": 5, "comment_id": "IC_2", "kind": "issue", "review_id": null, "author": "dependabot[bot]", "author_type": "Bot", "path": null, "in_reply_to": null, "thread_id": null, "created_at_src": "2026-11-27T13:00:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "comment_id": "RC_1", "kind": "review", "review_id": "PRR_1", "author": "lead", "author_type": "User", "path": "src/cache.ts", "in_reply_to": null, "thread_id": "PRT_1", "created_at_src": "2026-11-27T09:30:00.000Z"},
      {"repo": "o/r", "pr_number": 5, "comment_id": "RC_2", "kind": "review", "review_id": null, "author": "dev", "author_type": "User", "path": "src/cache.ts", "in_reply_to": "RC_1", "thread_id": "PRT_1", "created_at_src": "2026-11-27T09:45:00.000Z"},
    ] },
    // A thread's comment count is the thread's own total (12), not the two comments the page carried.
    pr_thread: { n: 2, has: [
      {"repo": "o/r", "pr_number": 5, "thread_id": "PRT_1", "is_resolved": true, "resolved_by": "dev", "is_outdated": false, "path": "src/cache.ts", "comment_count": 12},
      {"repo": "o/r", "pr_number": 5, "thread_id": "PRT_2", "is_resolved": false, "resolved_by": null, "is_outdated": true, "path": null, "comment_count": 0},
    ] },
    pr_file: { n: 5, has: [
      {"repo": "o/r", "pr_number": 5, "path": "src/cache.ts", "additions": 100, "deletions": 20, "status": "modified", "previous_path": null, "head_sha": "1".repeat(40)},
      {"repo": "o/r", "pr_number": 5, "path": "src/renamed.ts", "additions": 0, "deletions": 0, "status": "renamed", "previous_path": null, "head_sha": "1".repeat(40)},
      {"repo": "o/r", "pr_number": 5, "path": "src/old.ts", "additions": 0, "deletions": 10, "status": "removed", "previous_path": null, "head_sha": "1".repeat(40)},
    ] },
    ci_check: { n: 4, has: [
      {"repo": "o/r", "head_sha": "1".repeat(40), "check_id": "run:CR_1", "pr_number": 5, "kind": "check_run", "name": "build", "app": "GitHub Actions", "status": "completed", "conclusion": "success", "started_at": "2026-11-26T10:00:00.000Z", "completed_at": "2026-11-26T10:05:00.000Z"},
      {"repo": "o/r", "head_sha": "1".repeat(40), "check_id": "run:CR_2", "pr_number": 5, "kind": "check_run", "name": "lint", "app": null, "status": "in_progress", "conclusion": null, "started_at": "2026-11-26T10:00:00.000Z", "completed_at": null},
      {"repo": "o/r", "head_sha": "1".repeat(40), "check_id": "status:ci/legacy", "pr_number": 5, "kind": "status", "name": "ci/legacy", "app": null, "status": "pending", "conclusion": "pending", "started_at": null, "completed_at": null},
      {"repo": "o/r", "head_sha": "1".repeat(40), "check_id": "status:ci/deploy", "pr_number": 5, "kind": "status", "name": "ci/deploy", "app": null, "status": "completed", "conclusion": "success", "started_at": null, "completed_at": "2026-11-26T10:30:00.000Z"},
    ] },
    repo_commit: { n: 2, has: [
      {"repo": "o/r", "sha": "a1".repeat(20), "author_login": "dev", "author_email": "dev@example.com", "authored_at": "2026-11-28T09:00:00.000Z", "committed_at": "2026-11-28T10:00:00.000Z", "pr_number": 5, "is_revert": false, "message_line": "Fix cache", "ai_tools": ["copilot"], "additions": 5, "deletions": 2, "changed_files": 1},
      {"repo": "o/r", "sha": "b2".repeat(20), "author_login": null, "author_email": null, "authored_at": "2026-11-29T09:00:00.000Z", "committed_at": "2026-11-29T09:00:00.000Z", "pr_number": null, "is_revert": true, "message_line": "Revert \"Fix cache\"", "ai_tools": [], "additions": 2, "deletions": 5, "changed_files": null},
    ] },
    gh_release: { n: 2, has: [
      {"repo": "o/r", "release_id": "RE_1", "tag": "v1.0.0", "name": "One", "draft": false, "prerelease": true, "target_sha": "c3".repeat(20), "created_at_src": "2026-11-20T10:00:00.000Z", "published_at": "2026-11-20T11:00:00.000Z", "url": "https://github.com/o/r/releases/tag/v1.0.0"},
      {"repo": "o/r", "release_id": "RE_2", "tag": "v1.1.0", "name": null, "draft": true, "prerelease": false, "target_sha": null, "created_at_src": "2026-11-29T10:00:00.000Z", "published_at": null, "url": "https://github.com/o/r/releases/tag/untagged"},
    ] },
    deployment: { n: 2, has: [
      {"repo": "o/r", "deployment_id": "DE_1", "environment": "production", "sha": "a1".repeat(20), "created_at_src": "2026-11-28T11:00:00.000Z", "state": "success", "state_at": "2026-11-28T11:05:00.000Z"},
      {"repo": "o/r", "deployment_id": "DE_2", "environment": "staging", "sha": "b2".repeat(20), "created_at_src": "2026-11-29T11:00:00.000Z", "state": null, "state_at": null},
    ] },
    wf_run: { n: 4, has: [
      {"repo": "o/r", "run_id": "1001", "workflow": "CI", "event": "pull_request", "head_sha": "1".repeat(40), "head_branch": "main", "pr_numbers": [5, 7], "run_attempt": 2, "status": "completed", "conclusion": "success", "created_at_src": "2026-11-27T10:00:00.000Z", "run_started_at": "2026-11-27T10:00:05.000Z", "updated_at_src": "2026-11-27T10:12:00.000Z", "jobs_attempt": 2},
      {"repo": "o/r", "run_id": "1002", "workflow": "CI", "event": "push", "head_sha": "3".repeat(40), "head_branch": "feature", "pr_numbers": [], "run_attempt": 1, "status": "completed", "conclusion": "failure", "created_at_src": "2026-11-28T09:00:00.000Z", "run_started_at": "2026-11-28T09:00:03.000Z", "updated_at_src": "2026-11-28T09:05:00.000Z", "jobs_attempt": null},
      {"repo": "o/r", "run_id": "1003", "workflow": "Nightly", "event": "schedule", "head_sha": "4".repeat(40), "head_branch": "main", "pr_numbers": [], "run_attempt": 1, "status": "completed", "conclusion": "cancelled", "created_at_src": "2026-09-01T02:00:00.000Z", "run_started_at": null, "updated_at_src": "2026-09-01T02:30:00.000Z", "jobs_attempt": null},
      {"repo": "o/r", "run_id": "1004", "workflow": "CI", "event": "push", "head_sha": "5".repeat(40), "head_branch": "main", "pr_numbers": [], "run_attempt": 1, "status": "in_progress", "conclusion": null, "created_at_src": "2026-11-30T08:00:00.000Z", "run_started_at": "2026-11-30T08:00:02.000Z", "updated_at_src": "2026-11-30T08:01:00.000Z", "jobs_attempt": null},
    ] },
    wf_job: { n: 2, has: [
      {"repo": "o/r", "job_id": "9001", "run_id": "1001", "run_attempt": 2, "name": "build", "status": "completed", "conclusion": "success", "created_at_src": "2026-11-27T10:00:01.000Z", "started_at": "2026-11-27T10:00:10.000Z", "completed_at": "2026-11-27T10:05:00.000Z", "runner_name": "GitHub Actions 7"},
      {"repo": "o/r", "job_id": "9002", "run_id": "1001", "run_attempt": 2, "name": "test", "status": "completed", "conclusion": "failure", "created_at_src": "2026-11-27T10:00:01.000Z", "started_at": null, "completed_at": null, "runner_name": null},
    ] },
    // How far o/r is read: the whole year of pull requests and their details, so it counts as baselined.
    coverage_repo: { n: 1, has: [
      {"repo": "o/r", "prs_done": true, "details_done": true, "baselined": true},
    ] },
  },
  events: [],
};
