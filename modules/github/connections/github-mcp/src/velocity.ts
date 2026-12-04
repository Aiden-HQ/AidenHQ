// src_github's velocity data (docs/design/sources.md): per covered repo, pull request reviews, timeline, size and checks, releases,
// deployments and default-branch commits, for delivery metrics (lead time, review wait, CI time, deploy frequency). It is part of the
// one sync pass (sources.ts syncPass), as the owner or the App, background calls with the 20% rate reserve: no second poller, no LLM.
// A repo's first read is 365 days of baseline rows (no change log, never the event log), resumable: each repo's place is its scope row.
import type { Logger } from "pino";
import { capText, USERS, type Row, type SourceStore, type Table, tableDdl } from "@aidenhq/sdk/source-store";
import { aiTools } from "./ai-markers.js";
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
});
const COVERAGE = t("coverage_repo", ["repo"], {
  repo: "text", default_branch: "text", pushed_at: "timestamptz", prs_from: "timestamptz", prs_done: "boolean", commits_through: "timestamptz", releases_through: "timestamptz", deployments_through: "timestamptz", baselined: "boolean",
});
export const TABLES = [PR_STAT, PR_REVIEW, PR_EVENT, CI_CHECK, RELEASE, DEPLOYMENT, COMMIT, COVERAGE];
/** Columns added after a table first shipped: tableDdl only creates, so a warehouse that has the table gets them here (idempotent). */
const ADDED: [Table, string[]][] = [[PR_STAT, ["author_type", "ai_tools"]], [COMMIT, ["ai_tools"]]];
export const velocityTablesDdl = (schema: string) => [
  ...TABLES.map((x) => tableDdl(schema, x)),
  ...ADDED.flatMap(([x, cols]) => cols.map((c) => `ALTER TABLE ${schema}.${x.name} ADD COLUMN IF NOT EXISTS ${c} ${x.cols[c]};`)),
].join("\n");
/** Bumped when rows must be read again to fill a new column: a repo whose saved place is older starts its 365-day baseline over (upserts; no change log). Rev 3: the baseline grew from 90 to 365 days. */
const READ_REV = 3;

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
const QUEUE_LIMIT = 400;
const RUNNING_LIMIT = 100;
const RUNNING_DAYS = 3;
/** A repo pushed to this recently is read again, in case GraphQL's history hadn't caught up with the push when it was read. */
const PUSH_RECHECK = 3_600_000;
const LIVE_OVERLAP = 2 * 3_600_000;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const realEmail = (e: unknown): string | null => (typeof e === "string" && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && !/no-?reply/i.test(e) ? e.toLowerCase() : null);
const lower = (s: unknown) => (typeof s === "string" ? s.toLowerCase() : null);
/** A rate limit the pass can't wait out (its deadline): the pass ends here and resumes next time, it isn't a failure. */
const limited = (e: unknown) => (e as { need?: { cause?: string } })?.need?.cause === "rate_limited";

// Node ids, not databaseId: GraphQL's Int is 32-bit and GitHub's check run, review and deployment ids no longer fit it.
const REVIEW = `id state submittedAt author{login __typename ... on User{databaseId}} commit{oid}`;
const ITEM_TYPES = `itemTypes:[REVIEW_REQUESTED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT]`;
const TIMELINE = `__typename
    ... on ReviewRequestedEvent{id createdAt actor{login} requestedReviewer{__typename ... on User{login} ... on Team{slug}}}
    ... on ReadyForReviewEvent{id createdAt actor{login}} ... on ConvertToDraftEvent{id createdAt actor{login}}
    ... on MergedEvent{id createdAt actor{login}} ... on ClosedEvent{id createdAt actor{login}} ... on ReopenedEvent{id createdAt actor{login}}`;
const CONTEXT = `__typename ... on CheckRun{id name status conclusion startedAt completedAt checkSuite{app{name}}} ... on StatusContext{context state createdAt}`;
const PAGE = `pageInfo{hasNextPage endCursor}`;
const PR_FIELDS = `number url title body state isDraft createdAt updatedAt mergedAt closedAt additions deletions changedFiles headRefOid baseRefName mergeCommit{oid}
  author{login __typename ... on User{databaseId}} mergedBy{login} labels(first:20){nodes{name}}
  fc: commits(first:1){totalCount nodes{commit{authoredDate committedDate}}}
  hc: commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){${PAGE} nodes{${CONTEXT}}}}}}}
  reviews(first:100){${PAGE} nodes{${REVIEW}}}
  timelineItems(first:100, ${ITEM_TYPES}){${PAGE} nodes{${TIMELINE}}}`;
const PR_FRAGMENT = `fragment PR on PullRequest{${PR_FIELDS}}`;

type Out = { table: Table; row: Row };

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
      author_type: n.author ? (n.author.__typename === "Bot" || /\[bot\]$/.test(n.author.login ?? "") ? "Bot" : "User") : null, ai_tools: aiTools(n.body),
    },
  });
  for (const r of n.reviews?.nodes ?? []) {
    if (!r?.id || !r.submittedAt) continue; // a pending review isn't submitted yet
    out.push({ table: PR_REVIEW, row: { repo, pr_number: number, review_id: String(r.id), reviewer: person(r.author), state: lower(r.state), submitted_at: r.submittedAt, commit_sha: r.commit?.oid ?? null } });
  }
  const kinds: Record<string, string> = { ReviewRequestedEvent: "review_requested", ReadyForReviewEvent: "ready_for_review", ConvertToDraftEvent: "convert_to_draft", MergedEvent: "merged", ClosedEvent: "closed", ReopenedEvent: "reopened" };
  for (const e of n.timelineItems?.nodes ?? []) {
    const kind = kinds[e?.__typename];
    if (!kind || !e.id || !e.createdAt) continue;
    out.push({ table: PR_EVENT, row: { repo, pr_number: number, event_id: e.id, kind, actor: e.actor?.login ?? null, subject: e.requestedReviewer?.login ?? e.requestedReviewer?.slug ?? null, at: e.createdAt } });
  }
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

type Repo = { full: string; owner: string; name: string; pushed: string | null; branch: string | null };
type State = {
  rev?: number;
  prs?: { from: string; began?: string; after?: string | null; done?: boolean; live?: string };
  commits?: { through?: string; since?: string; after?: string | null; top?: string | null; pushed?: string | null };
  releases?: { through?: string; after?: string | null; top?: string };
  deployments?: { through?: string; after?: string | null; top?: string };
  checked?: string;
  /** The places a re-baseline started from: while its walk runs, a row created after its kind's place is news; one before it is history. */
  prior?: { prs?: string; commits?: string; releases?: string; deployments?: string };
};
const parseState = (c: string | null): State => { try { return c ? JSON.parse(c) : {}; } catch { return {}; } };
const baselined = (s: State) => !!(s.prs?.done && s.commits?.through && s.releases?.through && s.deployments?.through);
const coverageName = (e: string) => e.toLowerCase();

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
      if (limited(err)) throw err;
      if (!/failed \(404\)/.test(String(err))) complete = false;
      log?.warn({ repo: e, err: String(err).slice(0, 200) }, "src_github velocity: a covered repo can't be read");
    }
  }
  return { repos: [...repos.values()], complete };
}

type Opts = { coverage?: string[]; issuesSynced?: boolean; now?: number; log?: Pick<Logger, "info" | "warn">; deadline?: number; pass?: { total?: number; fetched?: number; finished?: boolean } };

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
    if (o.pass) Object.assign(o.pass, { finished: false });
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
  let written = 0;
  const put = async (table: Table, row: Row, baseline: boolean) => void ((await store.upsert(table, row, { baseline })) !== "same" && written++);
  /**
   * Whether a re-read row is history: a first read's, unless a re-baseline is running and the row was created after that kind's saved place
   * (a release, deployment or commit that happened while the re-read waited is news, and stays visible to `source_new`).
   */
  const history = (r: Repo, kind: "prs" | "commits" | "releases" | "deployments", createdAt: string | null | undefined, first: boolean) => {
    const prior = states.get(r.full)!.prior?.[kind];
    return first && !(prior && createdAt && Date.parse(createdAt) > Date.parse(prior));
  };
  const over = () => Date.now() >= deadline;
  let cut = false;
  /** A GraphQL read where an error on one repo or item leaves the rest of the answer usable (that item's data is null: skipped). */
  // `strict`: a read of one repo whose error would look like an empty answer (a null history or page) fails instead, so its place isn't saved past it.
  const gql = async (query: string, strict = false): Promise<any> => {
    const res = await gh.request(org, "POST", "/graphql", { query }, { deadline, partial: true });
    if (Array.isArray(res?.errors) && res.errors.length) {
      const error = JSON.stringify(res.errors[0]).slice(0, 300);
      if (strict) throw new Error(`GitHub answered with errors: ${error}`);
      log?.warn({ org, error }, "src_github velocity: GitHub answered with errors");
    }
    return res;
  };
  /** The rest of a pull request's reviews, timeline events and head check contexts when GitHub paged them (each read gives 100). */
  const complete = async (r: Repo, n: any) => {
    const head = (conn: any) => conn?.pageInfo?.hasNextPage;
    const more = async (conn: any, select: (after: string) => string, pick: (repo: any) => any) => {
      for (let pages = 0; head(conn) && pages < 20; pages++) {
        const next = pick((await gql(`query{ repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ ${select(JSON.stringify(conn.pageInfo.endCursor))} } rateLimit{cost remaining} }`, true)).data?.repository);
        if (!next) throw new Error("a pull request page was refused");
        conn.nodes.push(...(next.nodes ?? []));
        conn.pageInfo = next.pageInfo;
      }
    };
    await more(n.reviews, (a) => `pullRequest(number:${Number(n.number)}){ reviews(first:100, after:${a}){${PAGE} nodes{${REVIEW}}} }`, (repo) => repo?.pullRequest?.reviews);
    await more(n.timelineItems, (a) => `pullRequest(number:${Number(n.number)}){ timelineItems(first:100, after:${a}, ${ITEM_TYPES}){${PAGE} nodes{${TIMELINE}}} }`, (repo) => repo?.pullRequest?.timelineItems);
    // The head the first page was read at, by its oid: a push between pages must not mix another commit's checks in.
    const oid = n.hc?.nodes?.[0]?.commit?.oid;
    await more(n.hc?.nodes?.[0]?.commit?.statusCheckRollup?.contexts, (a) => `object(oid:${JSON.stringify(oid)}){ ... on Commit{ statusCheckRollup{ contexts(first:100, after:${a}){${PAGE} nodes{${CONTEXT}}} } } }`, (repo) => repo?.object?.statusCheckRollup?.contexts);
  };

  const save = async (r: Repo) => {
    const s = states.get(r.full)!;
    if (s.prior && baselined(s) && !cut) delete s.prior; // the re-baseline finished: what comes next is a plain read of its place
    await store.saveScope(scopeOf(r), JSON.stringify(s), baselined(s));
    await put(COVERAGE, {
      repo: r.full, default_branch: r.branch, pushed_at: r.pushed, prs_from: s.prs?.from ?? null, prs_done: !!s.prs?.done, commits_through: s.commits?.through ?? null,
      releases_through: s.releases?.through ?? null, deployments_through: s.deployments?.through ?? null, baselined: baselined(s),
    }, false);
  };
  /** A pull request's rows into the store; one that doesn't map is skipped (logged), never failing the rest. */
  // "skipped": the item itself doesn't map (nothing to retry); "retry": GitHub failed to give all of it (it stays due: in the queue, or its walk page).
  const writePr = async (r: Repo, n: any, baseline: boolean): Promise<"ok" | "skipped" | "retry"> => {
    let rows: Out[];
    try { rows = prRows(r.full, n); } catch (err) {
      log?.warn({ repo: r.full, number: n?.number, err: String(err).slice(0, 200) }, "src_github velocity: a pull request was skipped");
      return "skipped";
    }
    try { await complete(r, n); } catch (err) {
      if (limited(err)) throw err;
      log?.warn({ repo: r.full, number: n?.number, err: String(err).slice(0, 200) }, "src_github velocity: a pull request's pages couldn't be read; it is read again");
      return "retry";
    }
    rows = prRows(r.full, n); // again, now with every page
    for (const x of rows) await put(x.table, x.row, baseline);
    return "ok";
  };

  const prPage = (r: Repo, after?: string | null) => `query{ repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ pullRequests(first:${WALK_PAGE}, orderBy:{field:UPDATED_AT, direction:DESC}${after ? `, after:${JSON.stringify(after)}` : ""}){
    pageInfo{hasNextPage endCursor} nodes{...PR} } } rateLimit{cost remaining} } ${PR_FRAGMENT}`;

  try {
    // 1. Pull requests the issue sync saw change since their rows were read (repos whose baseline walk finished; the others are read by the walk).
    const ready = repos.filter((r) => states.get(r.full)?.prs?.done);
    if (ready.length) {
      const byName = new Map(ready.map((r) => [r.full.toLowerCase(), r]));
      const names = [...byName.keys()];
      const queue = (await store.pool.query(
        `SELECT i.repo, i.number FROM src_github.issue i LEFT JOIN src_github.pr_stat s ON s.repo = i.repo AND s.pr_number = i.number
         WHERE i.kind = 'pr' AND lower(i.repo) = ANY($1) AND i.source_updated_at >= $2 AND (s.pr_number IS NULL OR s.source_updated_at < i.source_updated_at)
         ORDER BY i.source_updated_at DESC LIMIT ${QUEUE_LIMIT}`, [names, new Date(now - BASELINE_DAYS * DAY).toISOString()])).rows as { repo: string; number: number }[];
      // A recent PR whose head still has a check running, or an open one with no check yet, is read again (GitHub doesn't always touch the PR when CI starts or finishes), until its checks have settled.
      const running = (await store.pool.query(
        `SELECT s.repo, s.pr_number AS number FROM src_github.pr_stat s WHERE lower(s.repo) = ANY($1) AND s.source_updated_at >= $2
         AND (EXISTS (SELECT 1 FROM src_github.ci_check c WHERE c.repo = s.repo AND c.pr_number = s.pr_number AND c.head_sha = s.head_sha AND c.status <> 'completed')
           OR (s.state = 'open' AND NOT EXISTS (SELECT 1 FROM src_github.ci_check c WHERE c.repo = s.repo AND c.pr_number = s.pr_number AND c.head_sha = s.head_sha)))
         ORDER BY s.source_updated_at DESC LIMIT ${RUNNING_LIMIT}`, [names, new Date(now - RUNNING_DAYS * DAY).toISOString()])).rows as { repo: string; number: number }[];
      for (const q of running) if (!queue.some((x) => x.repo.toLowerCase() === q.repo.toLowerCase() && x.number === q.number)) queue.push(q);
      for (let i = 0; i < queue.length && !over(); i += PR_BATCH) {
        const batch = queue.slice(i, i + PR_BATCH).filter((q) => byName.has(q.repo.toLowerCase()));
        const byRepo = new Map<string, number[]>();
        for (const q of batch) byRepo.set(q.repo.toLowerCase(), [...(byRepo.get(q.repo.toLowerCase()) ?? []), q.number]);
        const body = [...byRepo].map(([name, nums], k) => {
          const r = byName.get(name)!;
          return `r${k}: repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ ${nums.map((n) => `p${n}: pullRequest(number:${Number(n)}){...PR}`).join(" ")} }`;
        }).join("\n");
        const res = await gql(`query{ ${body} rateLimit{cost remaining} } ${PR_FRAGMENT}`);
        // An item GitHub errored on (its error path names it) is left as it was, so it stays due; the others in the batch land.
        const failed = new Set<string>((Array.isArray(res.errors) ? res.errors : []).map((e: any) => (Array.isArray(e?.path) ? e.path.slice(0, 2).join("/") : "")));
        for (const [k, [name, nums]] of [...byRepo].entries()) {
          for (const n of nums) {
            if (failed.has(`r${k}`) || failed.has(`r${k}/p${n}`) || failed.has("")) continue;
            await writePr(byName.get(name)!, res.data?.[`r${k}`]?.[`p${n}`] ?? null, false);
          }
        }
      }
      if (queue.length && over()) cut = true;
    }

    // 2. Default-branch commits of repos pushed to since their last read, or still in their first walk.
    for (const r of repos) {
      const s = states.get(r.full)!;
      const c = (s.commits ??= {});
      if (c.through && !c.since && c.pushed === r.pushed && !(r.pushed && now - Date.parse(r.pushed) < PUSH_RECHECK)) continue;
      if (over()) { cut = true; break; }
      const first = !c.through;
      const since = c.since ?? (c.through ? iso(Date.parse(c.through) - COMMIT_OVERLAP) : iso(now - BASELINE_DAYS * DAY));
      let after: string | null = c.after ?? null;
      let top: string | null = c.top ?? null;
      try {
        for (;;) {
          const res = await gql(`query{ repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ defaultBranchRef{ target{ ... on Commit{
              history(first:100, since:${JSON.stringify(since)}${after ? `, after:${JSON.stringify(after)}` : ""}){ pageInfo{hasNextPage endCursor}
                nodes{ oid message messageHeadline authoredDate committedDate author{ email user{login} } associatedPullRequests(first:1){nodes{number}} } } } } } } rateLimit{cost remaining} }`, true);
          const hist = res.data?.repository?.defaultBranchRef?.target?.history;
          for (const node of hist?.nodes ?? []) {
            let row;
            try { row = commitRow(r.full, node); } catch (err) {
              log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: a commit was skipped");
              continue;
            }
            await put(COMMIT, row, history(r, "commits", node.committedDate, first)); // a failed write ends this repo's read before its place is saved
            if (!top || node.committedDate > top) top = node.committedDate;
          }
          if (hist?.pageInfo?.hasNextPage && hist.pageInfo.endCursor) {
            after = hist.pageInfo.endCursor;
            Object.assign(c, { since, after, top });
            await save(r);
            if (over()) { cut = true; break; }
            continue;
          }
          const end = top && (!c.through || top > c.through) ? top : (c.through ?? since);
          s.commits = { through: end, pushed: r.pushed };
          await save(r);
          break;
        }
      } catch (err) {
        if (limited(err)) throw err;
        log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: commits of a repo failed");
      }
    }

    // 3. Releases and deployments, hourly per repo (a first read at once): the newest page of several repos per query, further pages only while a page is all inside the window.
    const due = repos.filter((r) => { const s = states.get(r.full)!; return !s.releases?.through || !s.deployments?.through || now - Date.parse(s.checked ?? "") >= RELDEP_EVERY; });
    for (let i = 0; i < due.length; i += REPO_BATCH) {
      if (over()) { cut = true; break; }
      const batch = due.slice(i, i + REPO_BATCH);
      const page = (kind: "releases" | "deployments") => kind === "releases"
        ? `releases(first:50, orderBy:{field:CREATED_AT, direction:DESC}, after:$AFTER){pageInfo{hasNextPage endCursor} nodes{id tagName name isDraft isPrerelease createdAt publishedAt url tagCommit{oid}}}`
        : `deployments(first:50, orderBy:{field:CREATED_AT, direction:DESC}, after:$AFTER){pageInfo{hasNextPage endCursor} nodes{id environment createdAt commit{oid} latestStatus{state createdAt}}}`;
      const fetchPage = async (rs: Repo[], kind: "releases" | "deployments", afters: Map<string, string | null>) => {
        const q = rs.map((r, k) => `r${k}: repository(owner:${JSON.stringify(r.owner)}, name:${JSON.stringify(r.name)}){ ${page(kind).replace("$AFTER", afters.get(r.full) ? JSON.stringify(afters.get(r.full)) : "null")} }`).join("\n");
        const res = await gql(`query{ ${q} rateLimit{cost remaining} }`);
        return rs.map((r, k) => ({ r, conn: res.data?.[`r${k}`]?.[kind] as { nodes?: any[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string } } | undefined }));
      };
      for (const kind of ["releases", "deployments"] as const) {
        const pending = new Map<string, Repo>(batch.map((r) => [r.full, r]));
        const afters = new Map<string, string | null>();
        const newest = new Map<string, string>();
        for (const r of batch) { // resume a walk an earlier pass left part-way
          const at = states.get(r.full)![kind];
          if (at?.after) afters.set(r.full, at.after);
          if (at?.top) newest.set(r.full, at.top);
        }
        while (pending.size && !over()) {
          let results;
          try { results = await fetchPage([...pending.values()], kind, afters); } catch (err) {
            if (limited(err)) throw err;
            log?.warn({ kind, err: String(err).slice(0, 200) }, "src_github velocity: a releases/deployments read failed");
            break;
          }
          for (const { r, conn } of results) {
            const s = states.get(r.full)!;
            const through = s[kind]?.through;
            const stop = through && kind === "deployments" ? Date.parse(through) - DEPLOYMENT_OVERLAP : now - BASELINE_DAYS * DAY;
            if (!conn) { pending.delete(r.full); continue; } // a repo GitHub wouldn't answer for: left as it was, tried again next hour
            let reachedOld = false;
            for (const node of conn?.nodes ?? []) {
              if (Date.parse(node?.createdAt) < stop) { reachedOld = true; continue; }
              let row;
              try { row = kind === "releases" ? releaseRow(r.full, node) : deploymentRow(r.full, node); } catch (err) {
                log?.warn({ repo: r.full, kind, err: String(err).slice(0, 200) }, "src_github velocity: an item was skipped");
                continue;
              }
              await put(kind === "releases" ? RELEASE : DEPLOYMENT, row, history(r, kind, node.createdAt, !through)); // a failed write ends the pass before the place is saved
              if (!newest.get(r.full) || node.createdAt > newest.get(r.full)!) newest.set(r.full, node.createdAt);
            }
            if (reachedOld || !conn.pageInfo?.hasNextPage) {
              pending.delete(r.full);
              const seen = newest.get(r.full);
              s[kind] = { through: seen && (!through || seen > through) ? seen : (through ?? iso(stop)) };
            } else {
              afters.set(r.full, conn.pageInfo.endCursor ?? null);
              s[kind] = { ...(through ? { through } : {}), after: conn.pageInfo.endCursor ?? null, top: newest.get(r.full) };
              await save(r);
            }
          }
        }
        if (pending.size) cut = true;
      }
      for (const r of batch) {
        const s = states.get(r.full)!;
        if (s.releases?.through && s.deployments?.through) s.checked = new Date(now).toISOString();
        await save(r);
      }
    }

    // 4. The baseline walk: a repo's pull requests, most recently updated first, back 365 days.
    for (const r of repos) {
      const s = states.get(r.full)!;
      if (s.prs?.done) continue;
      const walk = (s.prs ??= { from: iso(now - BASELINE_DAYS * DAY), began: iso(now) });
      while (!walk.done) {
        if (over()) { cut = true; break; }
        let res;
        try {
          res = await gql(prPage(r, walk.after), true);
        } catch (err) {
          if (limited(err)) throw err;
          log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: a pull request page failed");
          break;
        }
        const conn = res.data?.repository?.pullRequests;
        let old = !conn;
        let retry = false;
        for (const n of conn?.nodes ?? []) {
          if (n?.updatedAt && n.updatedAt < walk.from) { old = true; continue; }
          if ((await writePr(r, n, history(r, "prs", n?.updatedAt, true))) === "retry") retry = true;
        }
        if (retry) { await save(r); break; } // the page is read again next pass (what landed is a no-op then)
        if (old || !conn?.pageInfo?.hasNextPage) { walk.done = true; walk.live ??= walk.began; } // PRs changed while the walk ran are read by the live window, which starts where the walk did
        else walk.after = conn.pageInfo.endCursor;
        await save(r);
      }
    }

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
        try {
          while (!over()) {
            const conn: any = (await gql(prPage(r, after), true)).data?.repository?.pullRequests;
            let old = !conn;
            let retry = false;
            for (const n of conn?.nodes ?? []) {
              if (n?.updatedAt && n.updatedAt < from) { old = true; continue; }
              if ((await writePr(r, n, false)) === "retry") retry = true;
            }
            if (retry) break;
            if (old || !conn?.pageInfo?.hasNextPage) { whole = true; break; }
            after = conn.pageInfo.endCursor;
          }
        } catch (err) {
          if (limited(err)) throw err;
          log?.warn({ repo: r.full, err: String(err).slice(0, 200) }, "src_github velocity: a repo's recent pull requests couldn't be read");
        }
        if (whole) s.prs.live = started;
        else cut = true;
      }
    }
  } catch (err) {
    if (!limited(err)) throw err;
    cut = true;
    log?.info({ org }, "src_github velocity: the rate reserve ended this pass; it resumes next time");
  }

  for (const r of repos) await save(r);
  if (o.pass) Object.assign(o.pass, { total: repos.length, fetched: repos.filter((r) => baselined(states.get(r.full)!)).length, finished: !cut });
  log?.info({ org, repos: repos.length, rows: written, baselined: repos.filter((r) => baselined(states.get(r.full)!)).length }, "src_github velocity pass done");
  return written;
}
