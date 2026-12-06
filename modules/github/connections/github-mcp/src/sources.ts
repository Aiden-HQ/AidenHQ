// src_github writer (docs/design/sources.md), as the owner via the one client (projects.ts), every 15 minutes per configured org: issues/PRs updated since the org's cursor (org-scoped search, so cost doesn't grow with repos), and every discovered Projects (v2) board read in full (items gone are marked removed).
// A first sync (an org's issues, a new board) is a baseline: rows marked baseline, no change log. No LLM.
import type { Logger } from "pino";
import { isContentRefusal, type Projects } from "./projects.js";
import { capText, SourceStore, tableDdl, USERS, type Row, type Table } from "@aidenhq/sdk/source-store";
import { syncVelocity, velocityTablesDdl } from "./velocity.js";

export const ISSUE: Table = {
  name: "issue",
  key: ["repo", "number"],
  cols: {
    repo: "text", number: "integer", kind: "text", title: "text", body: "text", body_truncated: "boolean", state: "text", draft: "boolean",
    author: "text", assignees: "text[]", labels: "text[]", milestone: "text", url: "text", created_at_src: "timestamptz", closed_at: "timestamptz",
    merged_at: "timestamptz", source_updated_at: "timestamptz",
  },
  tracked: ["title", "state", "draft", "assignees", "labels", "milestone", "closed_at", "merged_at"],
  scope: "repo",
  url: "url",
  search: ["title", "body"],
};
const PROJECT: Table = {
  name: "project",
  key: ["project"],
  cols: { project: "text", org: "text", number: "integer", title: "text", url: "text", closed: "boolean", source_updated_at: "timestamptz" },
  tracked: ["title", "closed"],
  scope: "project",
  url: "url",
};
export const ITEM: Table = {
  name: "project_item",
  key: ["project", "item_id"],
  cols: {
    project: "text", item_id: "text", content_type: "text", title: "text", url: "text", repo: "text", number: "integer", state: "text",
    assignees: "text[]", labels: "text[]", fields: "jsonb", archived: "boolean", removed: "boolean", source_updated_at: "timestamptz",
  },
  tracked: ["title", "state", "assignees", "fields", "archived", "removed"],
  scope: "project",
  url: "url",
  search: ["title"],
};

const common = "baseline, first_seen_at, ingested_at, seq";
export const DDL = `${tableDdl("src_github", ISSUE)}
${tableDdl("src_github", PROJECT)}
${tableDdl("src_github", ITEM)}
${tableDdl("src_github", USERS)}
${velocityTablesDdl("src_github")}
CREATE OR REPLACE VIEW src_github.issues AS
  SELECT repo, number, kind, title, body, body_truncated, state, draft, author, assignees, labels, milestone, url, created_at_src, closed_at,
    merged_at, source_updated_at, ${common}, tsv FROM src_github.issue;
COMMENT ON VIEW src_github.issues IS 'GitHub issues and pull requests (kind) in the configured orgs. source_updated_at is GitHub''s; first_seen_at ours; baseline = from the first sync (not a recent change). body capped at 4 KB (body_truncated; url for the rest). Field changes: src_github.changes.';
CREATE OR REPLACE VIEW src_github.projects AS SELECT project, org, number, title, url, closed, source_updated_at, ${common} FROM src_github.project;
COMMENT ON VIEW src_github.projects IS 'Every Projects (v2) board in the configured orgs (project = org/number), discovered by the sync.';
CREATE OR REPLACE VIEW src_github.project_items AS
  SELECT project, item_id, content_type, title, url, repo, number, state, assignees, labels, fields, archived, removed, source_updated_at, ${common}, tsv
  FROM src_github.project_item;
COMMENT ON VIEW src_github.project_items IS 'Items on the boards: issue, pull request or draft, with every field value in fields (Status, Iteration {title,start}, dates, text, numbers). removed = no longer on the board. A field change is logged in src_github.changes as fields.<name>.';
CREATE OR REPLACE VIEW src_github.changes AS
  SELECT seq, entity, entity_id, scope, field, old_value, new_value, url, observed_at, false AS baseline FROM src_github.change;
COMMENT ON VIEW src_github.changes IS 'Field changes after the baseline: entity issue (scope = repo) or project_item (scope = project, field e.g. fields.Status), with observed_at (when the sync saw it; GitHub''s own time is the row''s source_updated_at).';
COMMENT ON TABLE src_github.users IS 'GitHub people seen in issues and pull requests: user_id (GitHub id), handle (login), email (the public profile email, else an address from their commits; never a noreply one; null when GitHub shows none).';
CREATE OR REPLACE VIEW src_github.pr_stats AS
  SELECT repo, pr_number, url, title, labels, author, state, draft, created_at_src, merged_at, closed_at, merged_by, additions, deletions, changed_files, commit_count,
    first_commit_authored_at, first_commit_committed_at, head_sha, base_ref, merge_commit_sha, source_updated_at, ${common}, author_type, ai_tools FROM src_github.pr_stat;
COMMENT ON VIEW src_github.pr_stats IS 'One row per pull request in the covered repos (velocity data): size (additions, deletions, changed_files, commit_count), first_commit_authored_at / first_commit_committed_at (git''s own dates of its first commit: lead time starts there), head_sha and base_ref at the last read, merged_at and closed_at from GitHub, merged_by. author_type is User or Bot (GitHub''s author type, or a [bot] login); ai_tools = the AI tools the PR body names (claude, copilot, codex, cursor, gemini, devin, aider; empty when none). state is open, closed or merged. All times are GitHub''s; source_updated_at is the PR''s updatedAt, ingested_at ours. Reviews, timeline and checks join on (repo, pr_number); labels and the body are also in issues. baseline = read in the repo''s first 365-day sync.';
CREATE OR REPLACE VIEW src_github.pr_reviews AS
  SELECT repo, pr_number, review_id, reviewer, state, submitted_at, commit_sha, ${common} FROM src_github.pr_review;
COMMENT ON VIEW src_github.pr_reviews IS 'Submitted reviews of covered pull requests: reviewer (login), state (approved, changes_requested, commented, dismissed), submitted_at (GitHub''s), commit_sha reviewed. A pending review is not here. Review wait = the first submitted_at after the PR was ready (pr_timeline) or opened.';
CREATE OR REPLACE VIEW src_github.pr_timeline AS
  SELECT repo, pr_number, event_id, kind, actor, subject, at, ${common} FROM src_github.pr_event;
COMMENT ON VIEW src_github.pr_timeline IS 'Events in a pull request''s life: kind review_requested (subject = the reviewer login or team slug), ready_for_review, convert_to_draft, merged, closed, reopened, head_ref_force_pushed (subject = the commit pushed to), labeled / unlabeled (subject = the label), review_dismissed (subject = the dismissed review''s author), added_to_merge_queue, removed_from_merge_queue, auto_merge_enabled, base_ref_changed (subject = old->new base), assigned (subject = the assignee); actor = who did it; at = GitHub''s time. A merged PR has both merged and closed events. Events of the later kinds are read for PRs from the day they were added (and backfilled over the last 365 days: velocity_coverage.details_done).';
CREATE OR REPLACE VIEW src_github.checks AS
  SELECT repo, head_sha, check_id, pr_number, kind, name, app, status, conclusion, started_at, completed_at, ${common} FROM src_github.ci_check;
COMMENT ON VIEW src_github.checks IS 'CI on each covered pull request''s head commit as last read: kind check_run (status queued, in_progress or completed; conclusion success, failure, cancelled, skipped, timed_out, ...; started_at and completed_at GitHub''s, so CI time = completed_at - started_at) or status (a commit status context: conclusion success, failure, error or pending; completed_at = when it was set). A rerun is a new check_id. Earlier heads of a PR keep the rows read while they were the head.';
CREATE OR REPLACE VIEW src_github.releases AS
  SELECT repo, release_id, tag, name, draft, prerelease, target_sha, created_at_src, published_at, url, ${common} FROM src_github.gh_release;
COMMENT ON VIEW src_github.releases IS 'Releases of the covered repos: tag, draft, prerelease, target_sha (the tag''s commit), created_at_src and published_at (GitHub''s; published_at is null for a draft).';
CREATE OR REPLACE VIEW src_github.deployments AS
  SELECT repo, deployment_id, environment, sha, created_at_src, state, state_at, ${common} FROM src_github.deployment;
COMMENT ON VIEW src_github.deployments IS 'GitHub deployments of the covered repos: environment, sha, created_at_src (GitHub''s) and the latest status (state: success, failure, error, inactive, in_progress, queued, pending, ...) with state_at, its time. Repos that deploy without GitHub deployments have none: use releases or merges.';
CREATE OR REPLACE VIEW src_github.commits AS
  SELECT repo, sha, author_login, author_email, authored_at, committed_at, pr_number, is_revert, message_line, ${common}, ai_tools, additions, deletions, changed_files FROM src_github.repo_commit;
COMMENT ON VIEW src_github.commits IS 'Commits on the covered repos'' default branch, by committed_at (GitHub''s; a commit merged in with an older committed_at than the last read is only in pr_stats). author_login is GitHub''s account for the author (null if none); author_email is the address in the commit, never a noreply one (null then): match people by it only as given. pr_number = the PR GitHub associates with the commit; is_revert = the message starts with Revert " or says This reverts commit; message_line is the first line. ai_tools = the AI tools the full message names (a Co-authored-by trailer naming an AI, or Generated with / via a tool; claude, copilot, codex, cursor, gemini, devin, aider; empty when none). additions, deletions and changed_files are the commit''s own diff size (changed_files null where GitHub doesn''t say). Every row is on the default branch: a direct push is a commit whose pr_number is null (no pull request GitHub associates with it).';
CREATE OR REPLACE VIEW src_github.velocity_coverage AS
  SELECT repo, default_branch, pushed_at, prs_from, prs_done, commits_through, releases_through, deployments_through, baselined, ${common}, details_done, runs_through, prs_read, commits_read FROM src_github.coverage_repo;
COMMENT ON VIEW src_github.velocity_coverage IS 'Which repos the velocity data covers and how far each is read: prs_from..now for pull requests once prs_done, commits_through, releases_through and deployments_through (GitHub times read up to), baselined = all four done (the first 365 days). Counts and ratios over the other views are only complete from there. details_done = every PR of the 365 days has its comments, review threads, files and later timeline kinds (pr_comments, pr_threads, pr_files, pr_timeline); runs_through = workflow runs are read up to there (the window is 21 weeks; jobs are read only for runs of the last 30 days on the repo''s default branch, so a run without jobs is outside that or not yet read). prs_read / commits_read say what the last baseline read of that part returned (rows landed, or an empty window read whole, or a refusal with GitHub''s reason), so a part with no rows is never ambiguous between empty, refused and not reached.';
CREATE OR REPLACE VIEW src_github.pr_comments AS
  SELECT c.repo, c.pr_number, c.comment_id, c.kind, c.review_id, c.author, c.author_type, c.path, c.in_reply_to, c.thread_id, t.is_resolved, t.resolved_by, c.created_at_src AS created_at,
    c.baseline, c.first_seen_at, c.ingested_at, c.seq FROM src_github.pr_comment c LEFT JOIN src_github.pr_thread t ON t.repo = c.repo AND t.thread_id = c.thread_id;
COMMENT ON VIEW src_github.pr_comments IS 'Comments on covered pull requests, no text: kind review (an inline comment: path, review_id joins pr_reviews.review_id, in_reply_to = the comment it answers, thread_id and the thread''s is_resolved / resolved_by) or issue (a conversation comment). author_type is User or Bot; created_at is GitHub''s. Ids are GraphQL node ids. A review thread''s comments are read up to 10 per thread (pr_threads.comment_count says how many exist). GitHub does not say when a thread was resolved, only by whom.';
CREATE OR REPLACE VIEW src_github.pr_threads AS
  SELECT repo, pr_number, thread_id, is_resolved, resolved_by, is_outdated, path, comment_count, ${common} FROM src_github.pr_thread;
COMMENT ON VIEW src_github.pr_threads IS 'Review threads of covered pull requests: is_resolved (as last read), resolved_by, is_outdated (the code it was on changed), path, comment_count (all its comments; pr_comments holds the first 10).';
CREATE OR REPLACE VIEW src_github.pr_files AS
  SELECT repo, pr_number, path, additions, deletions, status, previous_path, head_sha, ${common} FROM src_github.pr_file;
COMMENT ON VIEW src_github.pr_files IS 'The files of covered pull requests at head_sha (a push that drops a file removes its row): status added, modified, removed or renamed; previous_path = the old path of a renamed file (null if GitHub''s REST read of it failed). GitHub lists at most 3,000 files of a PR: when count(*) for a PR is below pr_stats.changed_files, the list was cut.';
CREATE OR REPLACE VIEW src_github.workflow_runs AS
  SELECT repo, run_id, workflow, event, head_sha, head_branch, pr_numbers, run_attempt, status, conclusion, created_at_src AS created_at, run_started_at, updated_at_src AS updated_at, jobs_attempt, ${common} FROM src_github.wf_run;
COMMENT ON VIEW src_github.workflow_runs IS 'GitHub Actions workflow runs of the covered repos over the last 21 weeks: workflow (name), event, head_sha, head_branch, pr_numbers (same-repo pull requests GitHub links), run_attempt (the latest), status, conclusion, created_at (queued), run_started_at, updated_at (GitHub''s). jobs_attempt = the attempt whose jobs are in workflow_jobs (null: not read, or outside the jobs rule in workflow_jobs).';
CREATE OR REPLACE VIEW src_github.workflow_jobs AS
  SELECT j.repo, j.job_id, j.run_id, j.run_attempt, j.name, j.status, j.conclusion, j.created_at_src AS created_at, j.started_at, j.completed_at, j.runner_name, j.baseline, j.first_seen_at, j.ingested_at, j.seq
  FROM src_github.wf_job j JOIN src_github.wf_run r ON r.repo = j.repo AND r.run_id = j.run_id AND r.jobs_attempt = j.run_attempt;
COMMENT ON VIEW src_github.workflow_jobs IS 'Jobs of completed workflow runs (the attempt in workflow_runs.jobs_attempt, read once per attempt), only for runs of the last 30 days on the repo''s default branch, newest first (older jobs already read stay): name, conclusion, created_at (queued), started_at, completed_at (GitHub''s: queue wait = started_at - created_at), runner_name. Join workflow_runs on (repo, run_id).';
GRANT SELECT ON src_github.issues, src_github.projects, src_github.project_items, src_github.changes, src_github.users, src_github.pr_stats, src_github.pr_reviews, src_github.pr_timeline,
  src_github.checks, src_github.releases, src_github.deployments, src_github.commits, src_github.velocity_coverage,
  src_github.pr_comments, src_github.pr_threads, src_github.pr_files, src_github.workflow_runs, src_github.workflow_jobs TO agents_open;`;

/** How long a search or list API may take to show an item: a sync re-reads this far behind its newest item (unchanged rows are no-ops). */
const LATE_WINDOW_MS = 2 * 3_600_000;
const DAY = 86_400_000;
const BASELINE_DAYS = 30;
const logins = (xs: unknown): string[] => (Array.isArray(xs) ? xs.map((u: any) => u?.login).filter(Boolean).sort() : []);

export function issueRow(i: any): Row {
  const repo = String(i.repository_url ?? "").split("/repos/")[1] ?? "";
  const b = capText(i.body ?? null);
  return {
    repo, number: i.number, kind: i.pull_request ? "pr" : "issue", title: capText(i.title).text, body: b.text, body_truncated: b.truncated, state: i.state,
    draft: !!i.draft, author: i.user?.login ?? null, assignees: logins(i.assignees), labels: (i.labels ?? []).map((l: any) => l.name).sort(),
    milestone: i.milestone?.title ?? null, url: i.html_url, created_at_src: i.created_at, closed_at: i.closed_at ?? null,
    merged_at: i.pull_request?.merged_at ?? null, source_updated_at: i.updated_at,
  };
}

const BOARDS = `query($org:String!,$after:String){organization(login:$org){projectsV2(first:50,after:$after){pageInfo{hasNextPage endCursor} nodes{number title url closed updatedAt}}}}`;
// No nested user-field connection (assignees come from the content): GraphQL cost multiplies through nested connections and the owner's 5,000 points/hour are shared.
const ITEMS = `query($org:String!,$number:Int!,$after:String){organization(login:$org){projectV2(number:$number){items(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{
  id isArchived updatedAt
  content{__typename ... on Issue{title url state number repository{nameWithOwner} assignees(first:10){nodes{login}} labels(first:20){nodes{name}}}
    ... on PullRequest{title url state number repository{nameWithOwner} assignees(first:10){nodes{login}} labels(first:20){nodes{name}}} ... on DraftIssue{title}}
  fieldValues(first:30){nodes{__typename
    ... on ProjectV2ItemFieldSingleSelectValue{name field{... on ProjectV2FieldCommon{name}}}
    ... on ProjectV2ItemFieldIterationValue{title startDate field{... on ProjectV2FieldCommon{name}}}
    ... on ProjectV2ItemFieldDateValue{date field{... on ProjectV2FieldCommon{name}}}
    ... on ProjectV2ItemFieldTextValue{text field{... on ProjectV2FieldCommon{name}}}
    ... on ProjectV2ItemFieldNumberValue{number field{... on ProjectV2FieldCommon{name}}}}}}}}}
  rateLimit{cost remaining}}`;

export function itemRow(project: string, n: any, refused = false): Row {
  const c = n.content ?? {};
  const fields: Record<string, unknown> = {};
  for (const v of n.fieldValues?.nodes ?? []) {
    const name = v?.field?.name;
    if (!name) continue;
    fields[name] = v.__typename.includes("Iteration") ? { title: v.title, start: v.startDate } : (v.name ?? v.date ?? capText(v.text).text ?? v.number ?? null);
  }
  // Content refused (an org the sign-in can't read): write only the board's own columns so stored content stays; an item with no content (a deleted issue) is written as returned.
  if (refused) return { project, item_id: n.id, fields, archived: !!n.isArchived, removed: false, source_updated_at: n.updatedAt ?? null };
  return {
    project, item_id: n.id, content_type: c.__typename ?? null, title: capText(c.title ?? null).text, url: c.url ?? null, repo: c.repository?.nameWithOwner ?? null,
    number: c.number ?? null, state: c.state ?? null, assignees: logins(c.assignees?.nodes), labels: (c.labels?.nodes ?? []).map((l: any) => l.name).sort(),
    fields, archived: !!n.isArchived, removed: false, source_updated_at: n.updatedAt ?? null,
  };
}

type Gh = Pick<Projects, "request" | "account">;

const BOARD_EVERY = 60 * 60_000;
const CLOSED_EVERY = 7 * 24 * BOARD_EVERY;

export async function syncOrg(store: SourceStore, gh: Gh, org: string, now = Date.now(), log?: Pick<Logger, "info">): Promise<number> {
  let cost = 0;
  await store.migrate(DDL);
  let written = 0;
  const put = async (t: Table, row: Row, baseline: boolean) => void ((await store.upsert(t, row, { baseline })) !== "same" && written++);
  const acct = await gh.account(org);

  // Search is sorted by updated ascending, at most 1000 per query, so the window moves up to the last one seen.
  for (const kind of ["issue", "pr"]) {
    const scope = `${kind}s:${org}`;
    const st = await store.scope(scope);
    const baseline = !st.baselined;
    let since = st.cursor ?? new Date(now - BASELINE_DAYS * DAY).toISOString().replace(/\.\d{3}Z$/, "Z");
    const passStart = since;
    // Every window this pass reads completely is baselined; one that couldn't account for every item leaves the scope open,
    // so the next pass backfills the items it missed instead of writing them as live changes.
    let scanned = true;
    for (;;) {
      let last = since;
      let complete = false;
      let total = 0;
      let ats: string[] = []; // each item's updated_at, in the order read (ascending), each taken once: where the next window starts
      // An item updating mid-walk moves to the end and shifts neighbours up, so a page boundary can skip one: a walk seeing fewer distinct items than the search counted is walked again.
      for (let attempt = 0; attempt < 3; attempt++) {
        const seen = new Set<number>();
        ats = [];
        for (let page = 1; page <= 10; page++) {
          const q = encodeURIComponent(`${acct.user ? "user" : "org"}:${org} is:${kind === "pr" ? "pull-request" : "issue"} updated:>=${since}`);
          const r = await gh.request(org, "GET", `/search/issues?q=${q}&sort=updated&order=asc&per_page=100&page=${page}`);
          if (page === 1) total = Number(r.total_count ?? 0);
          for (const i of r.items ?? []) {
            await put(ISSUE, issueRow(i), baseline);
            for (const u of [i.user, ...(i.assignees ?? [])].filter((u: any) => u?.id)) await put(USERS, { user_id: String(u.id), handle: u.login, is_bot: u.type === "Bot" }, false);
            if (i.updated_at > last) last = i.updated_at;
            if (i.updated_at && (!ats.length || i.updated_at > ats[ats.length - 1]!)) ats.push(i.updated_at);
            seen.add(i.id);
          }
          if ((r.items ?? []).length < 100) break;
        }
        // Complete when every distinct item the search counted was seen (past 1000, every item of the oldest 1000 asked for); a skipped item leaves a duplicate or gap, so the count comes out short and the walk repeats.
        complete = seen.size >= Math.min(total, 1000);
        if (complete) break;
      }
      // An item that moved on every attempt would leave the cursor past something never seen, so the cursor stays where it was and
      // the next pass reads the same window again (the upserts are idempotent).
      if (!complete) { scanned = false; break; }
      // More than the 1000 the search returns: the next window starts at the last 100 items seen (the 1000 is a place it stops, and an item updated during the walk moves up the order, so the boundary is re-read). The last
      // window, which reached the end, saves the cursor LATE_WINDOW_MS behind the newest item, so an item the search indexes late still lands inside the next read (never before this pass's start).
      let next: string;
      if (total > 1000) {
        next = ats.length > 100 ? ats[ats.length - 101]! : last;
        log?.info({ org, kind, since }, "src_github: over 1000 items updated in one window; the next read starts at the last 100 seen");
      } else {
        const back = new Date(Date.parse(last) - LATE_WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
        next = back > passStart ? back : passStart;
      }
      await store.saveScope(scope, next);
      if (total <= 1000 || next === since) break; // more than the 1000 the search returns: query again from `next`
      since = next;
    }
    await store.saveScope(scope, null, scanned);
  }

  // Boards are discovered each pass; open ones are read in full at most every BOARD_EVERY, closed ones once (a new board's first read is its baseline). Without Projects: read, or on a user account, there are none; issues and PRs still sync.
  if (!acct.projects) {
    log?.info({ org }, "src_github boards skipped: a user account has no organization Projects");
    return written;
  }
  let after: string | null = null;
  do {
    const r = await gh.request(org, "POST", "/graphql", { query: BOARDS, variables: { org, after } });
    const conn = r.data?.organization?.projectsV2;
    for (const b of conn?.nodes ?? []) {
      const project = `${org}/${b.number}`;
      const scope = `board:${project}`;
      const st = await store.scope(scope);
      await put(PROJECT, { project, org, number: b.number, title: b.title, url: b.url, closed: !!b.closed, source_updated_at: b.updatedAt }, !st.baselined);
      // Open boards are read hourly; a closed one weekly (it rarely changes, and an item whose content was refused is retried then).
      if (st.baselined && now - Date.parse(st.cursor ?? "") < (b.closed ? CLOSED_EVERY : BOARD_EVERY)) continue;
      const seen = new Set<string>();
      const stored = await store.pool.query(`SELECT item_id, content_type FROM src_github.project_item WHERE project = $1 AND NOT removed`, [project]);
      const unread = new Set<string>(stored.rows.filter((x: any) => x.content_type === null).map((x: any) => x.item_id)); // stored without its content: its first read is a backfill, not a change
      let cur: string | null = null;
      do {
        const p = await gh.request(org, "POST", "/graphql", { query: ITEMS, variables: { org, number: b.number, after: cur } });
        const items = p.data?.organization?.projectV2?.items;
        cost += p.data?.rateLimit?.cost ?? 0;
        const refused = new Set<number>((Array.isArray(p.errors) ? p.errors : []).filter(isContentRefusal).map((e: any) => e.path.at(-2)));
        for (const [i, n] of (items?.nodes ?? []).entries()) {
          seen.add(n.id);
          if (st.baselined && unread.has(n.id) && !refused.has(i)) {
            // Newly read content goes first, as a backfill (url included, so it's no difference below); then the board's own columns the normal way, logged with the url the change record links to.
            const full = itemRow(project, n);
            const { fields: _f, archived: _a, removed: _r, source_updated_at: _s, ...content } = full;
            await put(ITEM, content, true);
            await put(ITEM, { ...itemRow(project, n, true), url: full.url }, false);
          } else await put(ITEM, itemRow(project, n, refused.has(i)), !st.baselined);
        }
        cur = items?.pageInfo?.hasNextPage ? items.pageInfo.endCursor : null;
      } while (cur);
      for (const { item_id } of stored.rows) if (!seen.has(item_id)) await put(ITEM, { project, item_id, removed: true }, false);
      await store.saveScope(scope, new Date(now).toISOString(), true);
    }
    after = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after);
  if (cost) log?.info({ org, graphql_points: cost }, "src_github boards read");
  return written;
}

const EMAILS_EVERY = 7 * DAY;
const EMAILS_BATCH = 40;
/** The email pass's budget: people not reached stay due, so a rate-limit wait never holds the sync open to the hourly reset. */
const EMAILS_BUDGET_MS = 2 * 60_000;
const realEmail = (e: unknown): string | null => (typeof e === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && !/no-?reply/i.test(e) ? e.toLowerCase() : null);
/** A person GitHub no longer shows or can't search (renamed, deleted, blocked, unsearchable login): skipped, where any other failure (rate limit, 5xx) ends the pass to be retried. */
const gone = (err: unknown) => /failed \((?:404|410|422|451)\)/.test(String(err));
/** Commit search rejects a query of qualifiers alone (422), so the message text is an OR of common words. */
const COMMIT_TEXT = "(fix OR add OR update OR merge OR docs OR feat)";

/**
 * A real email for each person still without one: the public profile email, else the author address of their latest commits in the configured orgs (GitHub gives a non-owner no other address). Reads at most EMAILS_BATCH people per pass (scope `emails`: `after:<user_id>` mid-round, `done:<time>` once ended; the next round starts a week later); a person with neither stays null until then.
 * Time-bounded: `deadline` (EMAILS_BUDGET_MS from the pass start) caps the loop and every request's rate-limit wait; the round saves its place and the next pass resumes.
 */
export async function syncEmails(store: SourceStore, gh: Gh, orgs: string[], now = Date.now(), log?: Pick<Logger, "info">, deadline = Date.now() + EMAILS_BUDGET_MS): Promise<number> {
  const org = orgs[0];
  if (!org) return 0;
  const cur = (await store.scope("emails")).cursor ?? "";
  if (cur.startsWith("done:") && now - Date.parse(cur.slice(5)) < EMAILS_EVERY) return 0;
  const after = cur.startsWith("after:") ? cur.slice(6) : "0";
  const rows = (await store.pool.query(
    `SELECT user_id, handle FROM src_github.users WHERE email IS NULL AND NOT coalesce(is_bot, false) AND handle IS NOT NULL AND user_id ~ '^[0-9]+$' AND user_id::bigint > $1::bigint ORDER BY user_id::bigint LIMIT ${EMAILS_BATCH}`, [after])).rows;
  const scope = orgs.map((o) => `user:${o}`).join(" ");
  let found = 0;
  let done = after; // the last person fully read: a failure keeps the round's place there
  for (const { user_id, handle } of rows) {
    // Out of time: the people left stay due for the next pass, from this round's place.
    if (Date.now() >= deadline) break;
    let email: string | null = null;
    try {
      const u = await gh.request(org, "GET", `/users/${encodeURIComponent(handle)}`, undefined, { deadline });
      if (String(u.id) !== user_id) {
        done = user_id; // the login now belongs to someone else
        continue;
      }
      email = realEmail(u.email);
      if (!email) {
        const r = await gh.request(org, "GET", `/search/commits?q=${encodeURIComponent(`${COMMIT_TEXT} author:${handle} ${scope}`)}&sort=author-date&order=desc&per_page=10`, undefined, { deadline });
        // GitHub drops an author: it can't resolve and lists everyone's commits, so only this person's own count.
        for (const c of r.items ?? []) if (String(c.author?.login).toLowerCase() === handle.toLowerCase() && (email = realEmail(c.commit?.author?.email))) break;
      }
    } catch (err) {
      if (!gone(err)) {
        await store.saveScope("emails", `after:${done}`, true);
        throw err;
      }
      done = user_id;
      continue;
    }
    if (email) {
      await store.upsert(USERS, { user_id, email }, { baseline: false });
      found++;
    }
    done = user_id;
  }
  // A round that ran out of time or filled a batch resumes at its place; only an exhausted read list ends it, so a cheap quota costs a pass, never the rest of the round.
  const last = Date.now() >= deadline || rows.length === EMAILS_BATCH ? `after:${done}` : `done:${new Date(now).toISOString()}`;
  await store.saveScope("emails", last, true);
  log?.info({ people: rows.length, found }, "src_github emails read");
  return found;
}

/** The org of a scope row: `org:<org>`, `issues:<org>`, `prs:<org>` or `board:<org>/<n>`; undefined for another shape. */
const scopeOrg = (scope: string): string | undefined =>
  /^(?:org|issues|prs):(.+)$/.exec(scope)?.[1] ?? /^(?:board|velocity):([^/]+)\//.exec(scope)?.[1];

/** An org no longer configured: one `status = 'retired'` ingest_run row for `org:<org>` (a marker, not an error) so readers drop the stale failure at once, then its scope rows so a re-added org syncs from a clean baseline. Data rows stay. The writer role holds INSERT, not SELECT, on src_meta.ingest_run (sources.sql), so the marker is a direct INSERT. */
async function retireOrg(store: SourceStore, org: string, scopes: string[], log: Logger): Promise<void> {
  try {
    // Org names are case-insensitive and a config's spelling can change: passes may be recorded under either, so mark both (folded).
    const spellings = [...new Set([org, org.toLowerCase()])];
    for (const name of spellings) for (const kind of ["org", "velocity"]) await store.pool.query(`INSERT INTO src_meta.ingest_run (source, scope, started_at, rows, error, status) VALUES ($1, $2, now(), 0, NULL, 'retired')`, ["github", `${kind}:${name}`]);
    await store.pool.query(`DELETE FROM src_github.coverage_repo WHERE lower(split_part(repo, '/', 1)) = $1`, [org.toLowerCase()]); // its data rows stay; it just isn't covered any more
    for (const scope of scopes) await store.pool.query(`DELETE FROM src_github.scope WHERE scope = $1`, [scope]);
  } catch (err) {
    // The next tick sees the scope rows still there and retires the org then; one org never stops the others' passes.
    log.warn({ org, err: String(err).slice(0, 300) }, "src_github scope retirement failed");
  }
}

/** One sync pass (feed.ts's scheduler, every 15 minutes, or at once again while a velocity backfill ran out of time: it answers true then): each org in turn, recorded in src_meta.ingest_run (an unreadable org records its error). The configured list is authoritative: an org the writer still holds scope rows for that is no longer in it is retired first (retireOrg), orphans included. */
export function syncPass(store: SourceStore, gh: Gh, orgs: string[], log: Logger, coverage: string[] = []): () => Promise<boolean> {
  // The velocity data's owners: every synced org (a pass for an org the coverage doesn't name covers no repo of it, which prunes what it held) plus any owner the coverage names.
  const velocityOrgs = [...new Map([...orgs, ...coverage.map((e) => e.split("/")[0]!)].map((o) => [o.toLowerCase(), o])).values()];
  const configured = new Set([...orgs, ...velocityOrgs].map((o) => o.toLowerCase()));
  const retireRemoved = async () => {
    const held = new Map<string, string[]>(); // org (as the scope row spells it) -> its scope rows
    for (const scope of (await store.scopesByPrefix("")).keys()) {
      const org = scopeOrg(scope);
      if (org) held.set(org, [...(held.get(org) ?? []), scope]);
    }
    for (const [org, scopes] of held) if (!configured.has(org.toLowerCase())) await retireOrg(store, org, scopes, log);
  };
  return async () => {
    // src_github.scope exists only after migrate, which the sweep and pre-request scope row need first (even on a fresh warehouse).
    await store.migrate(DDL).catch((err) => log.warn({ err: String(err).slice(0, 300) }, "src_github migration failed"));
    await retireRemoved().catch((err) => log.warn({ err: String(err).slice(0, 300) }, "src_github scope retirement pass failed"));
    for (const org of orgs) {
      try {
        // Saved before the first request: an org whose every pass fails never reaches saveScope, and this row is what retireRemoved finds after the org leaves the config.
        await store.saveScope(`org:${org}`, null);
        const rows = await store.run("github", `org:${org}`, () => syncOrg(store, gh, org, Date.now(), log));
        log.info({ org, rows }, "src_github sync done");
      } catch (err) {
        log.warn({ org, err: String(err).slice(0, 300) }, "src_github sync failed");
      }
    }
    // The velocity data (velocity.ts) after the issues and PRs, its own recorded pass per owner: a failure here never costs another its sync.
    const synced = new Set(orgs.map((o) => o.toLowerCase()));
    let more = false;
    for (const org of velocityOrgs) {
      try {
        await store.run("github", `velocity:${org}`, async (pass) => {
          const rows = await syncVelocity(store, gh, org, { coverage, issuesSynced: synced.has(org.toLowerCase()), log, pass });
          more ||= (pass as { timedOut?: boolean }).timedOut === true;
          return rows;
        });
      } catch (err) {
        log.warn({ org, err: String(err).slice(0, 300) }, "src_github velocity failed");
      }
    }
    await syncEmails(store, gh, orgs, Date.now(), log).catch((err) => log.warn({ err: String(err).slice(0, 300) }, "src_github emails failed"));
    return more;
  };
}
