// GitHub REST client for AidenHQ's GitHub tools. Writes go as the actor client.ts's actorFor picks (the App where installed with the permissions, else the owner's sign-in, which can do anything the owner can). `guard` is all that stands between those credentials and these requests: it allows a fixed list of read endpoints plus agent writes (comments, new issues, adding an issue to an org project with a status via the GraphQL documents fixed in `GRAPHQL`, closing/reopening, labels and assignees, a comment-only review, re-running failed CI jobs). A review is never an approval: an agent's review never counts as a person's. Posted text ends with the AidenHQ footer naming the agent; which repos a write may touch is the AI reviewer's call per record plus what the identity can reach.
// Never add a route or GraphQL document without checking what it does.
import { hasFooter, withFooter } from "@aidenhq/sdk/attribution";
import { CLOSED_EVENT_SELECTION, closedBy } from "@aidenhq/sdk/closed-event";
import { GitHubNeed, MUTATIONS, RESOLVE_MAX, resolveThreadsDoc, type Actor, type GitHubAccess, type Op, type Target } from "./client.js";

const API = "https://api.github.com";
const NAME = "[A-Za-z0-9_.-]{1,100}";
const NUM = "[1-9][0-9]{0,9}";
const RUN = "[1-9][0-9]{0,15}";
const LABEL = "[^/]{1,300}";

/** Requests the token may make. Anything else is refused before it leaves the process. */
export const ROUTES: { method: Method; path: RegExp }[] = [
  { method: "GET", path: /^\/user$/ },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/comments$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/comments$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/collaborators/${NAME}/permission$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/compare/[0-9a-f]{40}\\.\\.\\.[0-9a-f]{40}$`) },
  { method: "GET", path: /^\/user\/repos$/ },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/branches/${LABEL}$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/commits/[0-9a-f]{40}$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}/reviews$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}/reviews/${RUN}/comments$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/comments/${NUM}$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}/files$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}/commits$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/commits/[0-9a-f]{40}/status$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/commits/[0-9a-f]{40}/check-runs$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/labels$`) },
  { method: "GET", path: /^\/search\/issues$/ },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/actions/runs$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/actions/runs/${RUN}$`) },
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/actions/jobs/${RUN}(?:/logs)?$`) },
  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/comments$`) },
  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/issues$`) },
  { method: "POST", path: /^\/graphql$/ },
  // Close/reopen (`guard` allows only state fields in the body), labels, assignees, reviews, re-running failed jobs.
  { method: "PATCH", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}$`) },
  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/labels$`) },
  { method: "DELETE", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/labels/${LABEL}$`) },
  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/assignees$`) },
  { method: "DELETE", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/${NUM}/assignees$`) },
  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}/reviews$`) },
  // Code review's posting (review-post.ts): the ack comment edit, summary update, file comment and the `aidenhq/review` status.
  { method: "GET", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/comments/${NUM}$`) },
  { method: "PATCH", path: new RegExp(`^/repos/${NAME}/${NAME}/issues/comments/${NUM}$`) },
  { method: "PUT", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}/reviews/${RUN}$`) },
  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}/comments/${NUM}/replies$`) },
  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/pulls/${NUM}/comments$`) },
  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/statuses/[0-9a-f]{40}$`) },
  { method: "POST", path: new RegExp(`^/repos/${NAME}/${NAME}/actions/runs/${RUN}/rerun-failed-jobs$`) },
];

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** Body fields each write may carry: an issue edit can only change its state and text, a review only its verdict and text. */
const BODY_FIELDS: { path: RegExp; method: Method; fields: string[] }[] = [
  { method: "PATCH", path: /\/issues\/[0-9]+$/, fields: ["state", "state_reason", "body"] },
  { method: "POST", path: /\/pulls\/[0-9]+\/reviews$/, fields: ["event", "body", "commit_id", "comments"] },
  { method: "PATCH", path: /\/issues\/comments\/[0-9]+$/, fields: ["body"] },
  { method: "PUT", path: /\/pulls\/[0-9]+\/reviews\/[0-9]+$/, fields: ["body"] },
  { method: "POST", path: /\/comments\/[0-9]+\/replies$/, fields: ["body"] },
  { method: "POST", path: /\/pulls\/[0-9]+\/comments$/, fields: ["commit_id", "path", "subject_type", "line", "side", "start_line", "start_side", "body"] },
  { method: "POST", path: /\/statuses\/[0-9a-f]{40}$/, fields: ["state", "context", "description", "target_url"] },
];
const STATUS = "aidenhq/review";
const COMMENT_FIELDS = ["path", "line", "side", "start_line", "start_side", "body"];

export const GRAPHQL = {
  project: `query($org: String!, $number: Int!) { organization(login: $org) { projectV2(number: $number) { id title url closed field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } } items(last: 50) { nodes { content { ... on Issue { repository { nameWithOwner } } } } } } } }`,
  addItem: MUTATIONS.ADD_PROJECT_ITEM,
  setStatus: MUTATIONS.SET_PROJECT_FIELD,
  issueCloser: `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { ${CLOSED_EVENT_SELECTION} } } }`,
  // Review threads (first comment's author and body, replies) and resolving one by id (review-post.ts resolves only its own).
  // Comment ids are 64-bit: read `fullDatabaseId` (a JSON string), never the deprecated 32-bit `databaseId`.
  reviewThreads: `query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved isOutdated viewerCanResolve path line comments(first: 100) { nodes { fullDatabaseId url body author { __typename login } } } } } } } }`,
} as const;
export { RESOLVE_MAX };
const GRAPHQL_DOCS = new Set<string>([...Object.values(GRAPHQL), ...Array.from({ length: RESOLVE_MAX }, (_, i) => resolveThreadsDoc(i + 1))]);

export class GitHubRefused extends Error {}

class GitHubHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** `fullDatabaseId` (a JSON string; `databaseId` is 32-bit and deprecated) as an id, or null when unusable: that comment is skipped, never taken for an id of its own. */
export function reviewCommentId(c: { fullDatabaseId?: string | null }): number | null {
  const id = Number(c.fullDatabaseId);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export function guard(method: string, path: string, body?: unknown): void {
  if (!ROUTES.some((r) => r.method === method && r.path.test(path))) throw new GitHubRefused(`refused a GitHub request that isn't allowed: ${method} ${path}`);
  if (path === "/graphql" && !GRAPHQL_DOCS.has(String((body as { query?: unknown } | undefined)?.query))) throw new GitHubRefused("refused a GraphQL request that isn't one of the fixed documents");
  const limit = BODY_FIELDS.find((b) => b.method === method && b.path.test(path));
  if (limit && Object.keys((body as object | undefined) ?? {}).some((k) => !limit.fields.includes(k))) throw new GitHubRefused(`refused a GitHub request with fields that aren't allowed: ${method} ${path}`);
  // A comment review only: an approval (or a change request) as the owner would count as the owner's own review.
  if (method === "POST" && /\/reviews$/.test(path) && (body as { event?: unknown } | undefined)?.event !== "COMMENT") throw new GitHubRefused("refused a review that isn't a comment: agents post COMMENT reviews only");
  // A standalone review comment is a file comment (code review's thread for a finding on a file without diff lines) or one line comment posted on its own (a refused anchor falls back into the review body).
  if (method === "POST" && /\/pulls\/[0-9]+\/comments$/.test(path)) {
    const c = isRecord(body) ? body : {};
    if (c.subject_type === "file") {
      if (["line", "side", "start_line", "start_side"].some((k) => k in c)) throw new GitHubRefused("refused a file comment that carries line fields");
    } else if (c.subject_type !== undefined || !Number.isInteger(c.line) || c.side !== "RIGHT" || (c.start_line !== undefined && !Number.isInteger(c.start_line))) {
      throw new GitHubRefused("refused a pull request comment that isn't a file comment or a RIGHT-side line comment");
    }
  }
  if (method === "POST" && /\/statuses\//.test(path) && (body as { context?: unknown } | undefined)?.context !== STATUS) throw new GitHubRefused(`refused a commit status that isn't ${STATUS}`);
  // Inline comments are advice: only on a plain comment review, each with only the fields of a line comment.
  const comments = (body as { comments?: unknown } | undefined)?.comments;
  if (method === "POST" && /\/reviews$/.test(path) && comments !== undefined) {
    if (!Array.isArray(comments) || (body as { event?: unknown }).event !== "COMMENT" || comments.some((c) => !c || Object.keys(c).some((k) => !COMMENT_FIELDS.includes(k)))) throw new GitHubRefused("refused review comments that aren't line comments on a COMMENT review");
  }
}

export interface Ref {
  owner: string;
  repo: string;
  number: number;
}

export const objectRef = (r: Ref) => `github:${r.owner.toLowerCase()}/${r.repo.toLowerCase()}#${r.number}`;

export function parseRef(input: { url?: string; repo?: string; number?: number }): Ref {
  const re = new RegExp(`^(?:https?://(?:www\\.)?github\\.com/)?(${NAME})/(${NAME})(?:/(?:issues|pull)/|#)(${NUM})(?:[/?#].*)?$`);
  const m = input.url?.trim().match(re);
  if (m) return { owner: m[1]!, repo: m[2]!.replace(/\.git$/, ""), number: Number(m[3]) };
  const r = input.repo?.trim().replace(/^https?:\/\/(?:www\.)?github\.com\//, "").replace(/\/$/, "").match(new RegExp(`^(${NAME})/(${NAME})$`));
  if (r && input.number && Number.isInteger(input.number) && input.number > 0) return { owner: r[1]!, repo: r[2]!, number: input.number };
  throw new Error("give an issue or pull request URL (https://github.com/owner/repo/issues/12), owner/repo#12, or repo (owner/repo) and number");
}

interface ProjectRef {
  org: string;
  number: number;
}

function parseProject(url: string): ProjectRef {
  const m = url.trim().match(new RegExp(`^(?:(?:https?://)?(?:www\\.)?github\\.com/)?orgs/(${NAME})/projects/(${NUM})(?:[/?#].*)?$`));
  if (!m) throw new Error("give an organization project URL (https://github.com/orgs/owner/projects/16); user projects aren't supported");
  return { org: m[1]!, number: Number(m[2]) };
}

const labelNames = (i: GhIssue) => i.labels.map((l) => (typeof l === "string" ? l : l.name));

/** "🔍  Triage" and "triage" are the same status. */
const statusKey = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const LOG_BYTES = 64_000;
const LOG_READ_MAX = 50_000_000;

/** The last LOG_BYTES characters of a response body, read as a stream (never the whole body in memory). `total` counts what was read. */
const LOG_HOSTS = [/(^|\.)actions\.githubusercontent\.com$/, /^productionresultssa\d*\.blob\.core\.windows\.net$/];
function logHostAllowed(to: string): boolean {
  try {
    const u = new URL(to);
    return u.protocol === "https:" && LOG_HOSTS.some((h) => h.test(u.hostname));
  } catch {
    return false;
  }
}

async function tailOf(res: Response): Promise<{ tail: string; total: number; capped: boolean }> {
  if (Number(res.headers.get("content-length") ?? 0) > LOG_READ_MAX) return { tail: "", total: Number(res.headers.get("content-length")), capped: true };
  const decoder = new TextDecoder();
  let tail = "";
  let total = 0;
  let capped = false;
  const reader = res.body?.getReader();
  for (;;) {
    const r = await reader?.read();
    if (!r || r.done) break;
    total += r.value.length;
    tail = (tail + decoder.decode(r.value, { stream: true })).slice(-LOG_BYTES);
    if (total >= LOG_READ_MAX) {
      capped = true;
      await reader!.cancel();
      break;
    }
  }
  return { tail, total, capped };
}
/** One github_issue_read reply's size in characters (the MCP output cap is ~13k; nothing may reach it and be cut silently). */
const READ_BUDGET = 8_000;
const BODY_MAX = 6_000;
const REVIEW_BODY_MAX = 600;
const MAX_REVIEWS = 6;
type Cursor = { at: string; id: number };
/**
 * One read's position: where comments and reviews resume. They are different collections, so their IDs are not comparable and
 * each side keeps its own time and ID.
 */
type Positions = { comment?: Cursor; review?: Cursor };
/** A GitHub time as one comparable string (UTC, with milliseconds). */
const iso = (t: string): string => new Date(t).toISOString();
const TIME = String.raw`\d{4}-\d\d-\d\dT[\d:.]+Z`;
/**
 * A position is "<comment time>#<comment id>~<review time>~<review id>", a side `-` when it has none. A bare time (or the older
 * "<time>#<id>") reads as both sides at that time; a bare time filters both by time only.
 */
function parseCursor(s: string): Positions | undefined {
  const m = new RegExp(`^(?:(-|${TIME})(?:#(\\d+))?)(?:~(-|${TIME})(?:~(\\d+))?)?$`).exec(s.trim());
  if (!m) return undefined;
  const side = (t: string, id: string | undefined): Cursor | undefined => (t === "-" || Number.isNaN(Date.parse(t)) ? undefined : { at: iso(t), id: Number(id ?? 0) });
  const comment = m[1] ? side(m[1], m[2]) : undefined;
  const review = m[3] ? side(m[3], m[4]) : comment; // no review side: an older cursor, both sides at one time
  // A side with a time that cannot be read is a refusal, not a silent reset; a "-" side is simply absent.
  const bad = (t: string | undefined) => Boolean(t && t !== "-" && Number.isNaN(Date.parse(t)));
  if (bad(m[1]) || bad(m[3])) return undefined;
  return comment || review ? { comment, review } : undefined;
}
const fmtCursor = (p: Positions): string => `${p.comment ? `${p.comment.at}#${p.comment.id}` : "-"}~${p.review ? `${p.review.at}~${p.review.id}` : "-"}`;
const afterCursor = (x: Cursor, since: Cursor): boolean => x.at > since.at || (x.at === since.at && x.id > since.id);
/** A text held to `max` characters; a cut says so (`<field>_clipped`), never silently. */
function clip(text: string, max: number, field: string): Record<string, unknown> {
  const m = Math.max(500, max);
  return text.length > m ? { [field]: text.slice(0, m), [`${field}_clipped`]: `${m} of ${text.length} characters` } : { [field]: text };
}
const FILES_BUDGET = 12_000;
const LOG_STEP = 6_000;
const LOG_PAGE = 10_000;
const PATCH_FILE = 4_000;

function splitRepo(repo: string): { owner: string; name: string } {
  const m = repo.match(new RegExp(`^(${NAME})/(${NAME})$`));
  if (!m) throw new Error("repo is owner/repo");
  return { owner: m[1]!, name: m[2]! };
}

type Fetch = typeof fetch;

/** GitHub's refusal, with the `errors[]` entries that name the rejected field (a 422 otherwise reads only "Validation Failed"). */
export function errorDetail(body: unknown): string {
  if (typeof body !== "object" || body === null) return JSON.stringify(body ?? "").slice(0, 200);
  const b = body as { message?: unknown; errors?: unknown };
  const message = typeof b.message === "string" ? b.message : "";
  const errors = Array.isArray(b.errors) ? b.errors : [];
  const parts = errors.slice(0, 10).flatMap((e) => {
    if (typeof e === "string") return [e];
    if (typeof e !== "object" || e === null) return [];
    const o = e as { resource?: unknown; field?: unknown; code?: unknown; message?: unknown };
    const where = [o.resource, o.field].filter((x): x is string => typeof x === "string" && Boolean(x)).join(".");
    const code = typeof o.code === "string" ? o.code : "";
    const text = typeof o.message === "string" ? o.message : "";
    return [[where, code, text].filter(Boolean).join(": ")];
  }).filter(Boolean);
  const detail = [message, ...parts].filter(Boolean).join("; ");
  return (detail || JSON.stringify(body)).slice(0, 600);
}

export class GitHub {
  constructor(
    private readonly access: GitHubAccess,
    private readonly fetchImpl: Fetch = fetch,
    readonly actor?: Actor,
  ) {}

  with(actor: Actor): GitHub {
    return new GitHub(this.access, this.fetchImpl, actor);
  }

  async on(target: Target, op: Op): Promise<GitHub> {
    return this.actor ? this : this.with(await this.access.actorFor(target, op));
  }

  available(): boolean {
    return this.access.connected();
  }

  async request<T>(method: Method, path: string, opts: { query?: Record<string, string | number>; body?: unknown; text?: boolean } = {}): Promise<T> {
    guard(method, path, opts.body);
    const url = new URL(path, API);
    // ".." passes the name pattern but URL resolution would move the path.
    if (url.origin !== API || url.pathname !== path) throw new GitHubRefused(`refused a GitHub request that isn't allowed: ${method} ${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
    if (!opts.text) {
      // Through the owner's client: its rate limiter, and a typed need (client.ts) for what the owner must fix.
      const r = await this.access.rest(method, `${url.pathname}${url.search}`, opts.body, this.actor ? { actor: this.actor } : {});
      // GitHub answers 404 for private repositories the account can't see.
      if (r.status >= 300) throw new GitHubHttpError(r.status, `GitHub ${r.status} for ${method} ${url.pathname}${r.status === 404 ? " (not found, or the user has no access)" : ""}: ${errorDetail(r.body)}`);
      // DELETE …/labels answers with the remaining labels; some writes answer 201/204 with nothing.
      return (r.body ?? {}) as T;
    }
    // A job's log answers with a redirect to a pre-signed download: asked for with the actor's token, followed once without it.
    if (!this.actor) throw new GitHubRefused("a job log is read through its actor (actions_read)");
    const res = await this.fetchImpl(url, {
      method,
      redirect: "manual",
      headers: { authorization: `Bearer ${await this.actor.gitToken()}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aidenhq-github-mcp" },
      signal: AbortSignal.timeout(30_000),
    });
    {
      const to = res.headers.get("location");
      if (res.status !== 302 || !to || !logHostAllowed(to)) throw new Error(`GitHub ${res.status} for ${method} ${url.pathname}: no log download`);
      const dl = await this.fetchImpl(to, { redirect: "error", signal: AbortSignal.timeout(30_000) });
      if (!dl.ok) throw new Error(`log download answered ${dl.status}`);
      return (await tailOf(dl)) as T;
    }
  }

  async whoami(): Promise<{ login: string }> {
    const u = await this.request<{ login: string }>("GET", "/user");
    return { login: u.login };
  }

  /**
   * An issue or pull request with its conversation, only what is new: comments (and reviews) after the `since` cursor, oldest first,
   * the reply held to READ_BUDGET characters. A reply that can't hold them all says so and names the cursor to continue from;
   * `next_since` is the cursor for the next read ("<comment time>#<comment id>~<review time>~<review id>", or a bare time).
   */
  async read(ref: Ref, opts: { since?: string; full_body?: boolean; body_offset?: number } = {}): Promise<unknown> {
    const base = `/repos/${ref.owner}/${ref.repo}`;
    const issue = await this.request<GhIssue>("GET", `${base}/issues/${ref.number}`);
    const isPr = Boolean(issue.pull_request);
    const since = opts.since ? parseCursor(opts.since) : undefined;
    if (opts.since && !since) throw new GitHubRefused(`since must be a time or the next_since of an earlier read, not "${opts.since.slice(0, 60)}"`);
    const commentAt = since?.comment;
    const fresh: GhComment[] = [];
    if (issue.comments > 0) {
      for (let p = 1; p <= 10; p++) {
        const page = await this.request<GhComment[]>("GET", `${base}/issues/${ref.number}/comments`, { query: { per_page: 100, page: p, ...(commentAt ? { since: iso(new Date(Date.parse(commentAt.at) - 1000).toISOString()) } : {}) } });
        fresh.push(...page);
        if (page.length < 100) break;
      }
    }
    const newer = fresh.map((c) => ({ c, at: iso(c.updated_at ?? c.created_at), id: c.id })).filter((x) => !commentAt || afterCursor(x, commentAt)).sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : x.id - y.id));
    let latest = undefined as Cursor | undefined;
    let reviewLatest = undefined as Cursor | undefined;
    let reviewsHeld = false; // reviews past MAX_REVIEWS wait for the next read
    const out: Record<string, unknown> = {
      repo: `${ref.owner}/${ref.repo}`,
      number: issue.number,
      kind: isPr ? "pull_request" : "issue",
      url: issue.html_url,
      title: issue.title,
      state: issue.state,
      state_reason: issue.state_reason ?? undefined,
      author: issue.user?.login,
      labels: labelNames(issue),
      assignees: issue.assignees?.map((a) => a.login),
      milestone: issue.milestone?.title,
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      closed_at: issue.closed_at ?? undefined,
      comments_total: issue.comments,
    };
    if (!since) {
      const body = issue.body ?? "";
      // A long body comes a BODY_MAX page at a time from `body_offset` for clients capped at ~13k; `full_body` returns it whole.
      const page = opts.full_body ? 1 : Math.max(1, Math.floor((opts.body_offset ?? 0) / BODY_MAX) + 1);
      const from = (page - 1) * BODY_MAX;
      const to = opts.full_body ? body.length : from + BODY_MAX;
      out.body = body.slice(from, to);
      if (body.length > BODY_MAX) {
        if (opts.full_body) out.body_note = `the whole ${body.length}-character body, over the ~13k reply cap: a capped client may cut it; body_offset pages it ${BODY_MAX} characters at a time`;
        else {
          out.body_note = `characters ${from}–${Math.min(to, body.length)} of ${body.length}`;
          if (from > 0) out.body_prev = `call with body_offset: ${from - BODY_MAX} for the previous part`;
          if (to < body.length) out.body_more = `call with body_offset: ${to} for the next part`;
        }
      }
    } else out.body_note = "the body is left out on a read with since: read without since for it";
    if (!isPr && issue.state === "closed") {
      const c = await this.optional(() => this.graphql<{ repository?: { issue?: Parameters<typeof closedBy>[0] } | null }>("issueCloser", { owner: ref.owner, name: ref.repo, number: ref.number }));
      const by = closedBy(c.value?.repository?.issue);
      if (by) out.closed_by = by;
      if (c.error) out.closed_by_error = c.error;
    }
    if (isPr) {
      const pr = await this.request<GhPull>("GET", `${base}/pulls/${ref.number}`);
      // Reviews are paged in the order GitHub returns them (oldest first), so a burst of more than MAX_REVIEWS between two
      // reads is read a reply at a time: the cursor moves only past the reviews actually shown, and the rest come next.
      // A pending review has no `submitted_at`; it is part of the initial read (the first read returns everything to date), and has no
      // time to place against a cursor after it. It is shown on the initial read only, and never moves the cursor.
      const reviewAt = since?.review;
      const reviews: GhReview[] = [];
      for (let page = 1; page <= 10; page++) {
        const got = await this.request<GhReview[]>("GET", `${base}/pulls/${ref.number}/reviews`, { query: { per_page: 100, page } });
        for (const r of got) {
          const at = r.submitted_at ? iso(r.submitted_at) : "";
          if (!at ? !since : !reviewAt || afterCursor({ at, id: r.id ?? 0 }, reviewAt)) reviews.push(r);
        }
        if (got.length < 100 || reviews.length > MAX_REVIEWS) break;
      }
      // The cursor stops at the last review shown, so one left for the next read is not skipped.
      const shownReviews = reviews.slice(0, MAX_REVIEWS);
      reviewsHeld = reviews.length > MAX_REVIEWS;
      const lastShown = shownReviews.at(-1);
      if (lastShown?.submitted_at) reviewLatest = { at: iso(lastShown.submitted_at), id: lastShown.id ?? 0 };
      // Commit statuses on the head (e.g. `aidenhq/review`) and the Actions check runs (CI) are separate lists:
      // a name missing from `statuses` may still be a check run, so both are read. A read that fails is reported
      // rather than flattened to [] (which reads as "no checks").
      const sha = /^[0-9a-f]{40}$/.test(String(pr.head?.sha)) ? pr.head!.sha! : undefined;
      const statuses = sha ? await this.optional(() => this.request<{ statuses?: GhStatus[] }>("GET", `${base}/commits/${sha}/status`)) : {};
      const checks = sha ? await this.optional(() => this.request<{ check_runs?: GhCheckRun[] }>("GET", `${base}/commits/${sha}/check-runs`, { query: { filter: "latest", per_page: 100 } })) : {};
      out.pull_request = {
        draft: pr.draft,
        merged: pr.merged,
        merged_at: pr.merged_at ?? undefined,
        merge_commit_sha: pr.merge_commit_sha ?? undefined,
        base: pr.base?.ref,
        head: pr.head?.ref,
        head_sha: pr.head?.sha,
        additions: pr.additions,
        deletions: pr.deletions,
        changed_files: pr.changed_files,
        files_note: "the changed files are listed by github_pr_files",
        statuses: (statuses.value?.statuses ?? []).map((s) => ({ context: s.context, state: s.state, description: s.description ?? "" })),
        check_runs: (checks.value?.check_runs ?? []).map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion, run_id: runIdOf(c), job_id: c.id, url: c.html_url })),
        ...(statuses.error ? { statuses_error: statuses.error } : {}),
        ...(checks.error ? { check_runs_error: checks.error } : {}),
        reviews: shownReviews.map((r) => ({ author: r.user?.login, state: r.state, submitted_at: r.submitted_at, ...clip(r.body ?? "", REVIEW_BODY_MAX, "body") })),
        ...(reviewsHeld ? { reviews_note: "more reviews than fit in a reply: read again with next_since, which passes only the reviews shown here" } : {}),
      };
    }
    // Comments fill what the reply has left of READ_BUDGET; the first one always goes in (clipped, and said so, when alone it is too big).
    const shown: unknown[] = [];
    let used = JSON.stringify(out).length;
    let taken = 0;
    for (const x of newer) {
      const item = { id: x.id, author: x.c.user?.login, created_at: x.c.created_at, ...(x.at !== x.c.created_at ? { edited_at: x.at } : {}), url: x.c.html_url, ...clip(x.c.body ?? "", taken === 0 ? READ_BUDGET - used - 300 : Infinity, "body") };
      const size = JSON.stringify(item).length + 1;
      if (taken > 0 && used + size > READ_BUDGET) break;
      shown.push(item);
      used += size;
      taken++;
      latest = { at: x.at, id: x.id };
    }
    // Each side advances only past what was shown, never past the other side: comments and reviews are filtered separately, so a
    // comment newer than a held-back review can't step over it (the review's own side stays at the last review shown), and a
    // review's ID can't compare against a comment's.
    const left = newer.length - taken;
    // A side with nothing new keeps where it was: the cursor it came in with, or the item's own time on an initial read.
    const at = since ? (since.comment ?? since.review)?.at : issue.updated_at && !Number.isNaN(Date.parse(issue.updated_at)) ? iso(issue.updated_at) : undefined;
    const comment = latest ?? since?.comment ?? (at ? { at, id: 0 } : undefined);
    const review = reviewLatest ?? since?.review ?? (at ? { at, id: 0 } : undefined);
    const position: Positions = { comment, review };
    const nextSince = comment || review ? fmtCursor(position) : since ? opts.since : issue.updated_at;
    out.comments = shown;
    out.comments_shown = taken;
    if (left > 0) out.more = `${left} more comments: call github_issue_read again with since=${nextSince}`;
    else if (taken === 0) out.note = since ? `no new comments since ${opts.since}` : "no comments yet";
    out.next_since = nextSince;
    return out;
  }

  /** A finished job's log: by default the failing step's tail (its name, the log from its start, last LOG_STEP characters); `full` pages the whole log (last LOG_BYTES) from the end, LOG_PAGE characters a page, `page` 1 being the end. */
  async jobLog(repo: string, jobId: number, opts: { full?: boolean; page?: number } = {}): Promise<unknown> {
    const { owner, name } = splitRepo(repo);
    const gh = await this.on({ repo: `${owner}/${name}` }, "actions_read");
    const { tail, total, capped } = await gh.request<{ tail: string; total: number; capped: boolean }>("GET", `/repos/${owner}/${name}/actions/jobs/${jobId}/logs`, { text: true });
    const clipped = capped || total > LOG_BYTES;
    const held = clipped ? { held: capped ? `the log is over ${LOG_READ_MAX} bytes: ${total ? "the tail of its first part" : "not read"}` : `only the last ${LOG_BYTES} of ${total} bytes are read` } : {};
    const head = { repo: `${owner}/${name}`, job_id: jobId };
    if (opts.full) {
      const page = opts.page ?? 1;
      const end = tail.length - LOG_PAGE * (page - 1);
      const text = tail.slice(Math.max(0, end - LOG_PAGE), Math.max(0, end));
      return { ...head, ...held, page, log: text, ...(end - LOG_PAGE > 0 ? { more: `${end - LOG_PAGE} earlier characters: call with full: true, page: ${page + 1}` } : {}) };
    }
    const job = await this.optional(() => gh.request<{ steps?: { name: string; conclusion: string | null }[] }>("GET", `/repos/${owner}/${name}/actions/jobs/${jobId}`));
    const steps = job.value?.steps ?? [];
    const failedAt = steps.findIndex((s) => s.conclusion === "failure");
    const step = failedAt >= 0 ? steps[failedAt]!.name : undefined;
    const own = step ? tail.indexOf(`##[group]${step}`) : -1;
    const err = own >= 0 ? own : tail.indexOf("##[error]");
    const from = own >= 0 ? own : err < 0 ? 0 : Math.max(0, tail.lastIndexOf("##[group]", err));
    // The slice ends at the next step's own header, not the next group: a step's output can hold groups of its own (run-suites.sh
    // does), and ending at those would drop the failing step's details.
    const nextStep = failedAt >= 0 ? steps[failedAt + 1]?.name : undefined;
    const next = nextStep ? tail.indexOf(`##[group]${nextStep}`, own >= 0 ? own + 1 : Math.max(0, from)) : -1;
    const section = tail.slice(from, next < 0 ? undefined : next);
    const text = section.slice(-LOG_STEP);
    return {
      ...head,
      ...held,
      ...(step ? { failing_step: step } : {}),
      scope: own >= 0 ? "the failing step" : err < 0 ? "the end of the log (no error line found)" : "the log from its first error line (the failing step's own start was not found)",
      log: text,
      ...(text.length < section.length || section.length < tail.length ? { more: `showing the last ${text.length} of ${section.length} characters of ${err < 0 ? "the log" : "the step"}; full: true pages the whole log from the end` } : {}),
    };
  }

  /** A PR's changed files: stats by default (no patches), from `offset`; with `patches` each clipped patch (said so), as many files as FILES_BUDGET holds, naming the offset to continue from. */
  async prFiles(ref: Ref, opts: { patches?: boolean; offset?: number } = {}): Promise<unknown> {
    const offset = opts.offset ?? 0;
    type F = { filename: string; status: string; additions: number; deletions: number; patch?: string };
    const pageOf = (p: number) => this.request<F[]>("GET", `/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/files`, { query: { per_page: 100, page: p } });
    const p0 = Math.floor(offset / 100) + 1;
    let files = await pageOf(p0);
    let maybeMore = files.length === 100;
    if (offset % 100 > 0 && maybeMore) {
      const n = await pageOf(p0 + 1);
      files = files.concat(n);
      maybeMore = n.length === 100;
    }
    const rest = files.slice(offset % 100);
    const shown: unknown[] = [];
    // The reply is emitted as indented JSON (main.ts), so the budget is measured on that whole rendering, `more` included: each file is added only while the response it makes still fits, so the continuation lands inside the client's cap.
    const build = (list: unknown[]) => ({
      repo: `${ref.owner}/${ref.repo}`,
      number: ref.number,
      offset,
      files: list,
      ...(list.length < rest.length || maybeMore ? { more: `call with offset: ${offset + list.length} for the next files` } : {}),
      ...(opts.patches ? {} : { note: "stats only: patches: true returns the patches, paged" }),
    });
    const fits = (list: unknown[]) => JSON.stringify(build(list), null, 2).length <= FILES_BUDGET;
    for (const f of rest) {
      const item: Record<string, unknown> = { filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions };
      if (opts.patches) {
        const patch = f.patch ?? "";
        const room = Math.max(500, FILES_BUDGET - JSON.stringify(build([...shown, item]), null, 2).length - 300);
        const take = Math.min(PATCH_FILE, room);
        item.patch = patch.slice(0, take);
        if (take < patch.length) item.patch_clipped = `${take} of ${patch.length} characters`;
      }
      if (shown.length > 0 && !fits([...shown, item])) break;
      shown.push(item);
    }
    return build(shown);
  }

  async search(query: string, limit = 20): Promise<unknown> {
    const res = await this.request<{ total_count: number; items: GhIssue[] }>("GET", "/search/issues", { query: { q: query, per_page: limit } });
    return {
      total: res.total_count,
      items: res.items.map((i) => ({
        repo: i.repository_url.replace(`${API}/repos/`, ""),
        number: i.number,
        kind: i.pull_request ? "pull_request" : "issue",
        title: i.title,
        state: i.state,
        author: i.user?.login,
        updated_at: i.updated_at,
        url: i.html_url,
      })),
    };
  }

  async comment(ref: Ref, body: string, agent: string): Promise<{ url: string; id: number; objects: string[] }> {
    const c = await (await this.on({ repo: `${ref.owner}/${ref.repo}` }, "issue")).request<GhComment>("POST", `/repos/${ref.owner}/${ref.repo}/issues/${ref.number}/comments`, { body: { body: withFooter(body, agent) } });
    return { url: c.html_url, id: c.id, objects: [`${objectRef(ref)}/comment/${c.id}`] };
  }

  /** The repository's own labels, with their exact names, for what the user wrote; refuses one that doesn't exist (GitHub would create it). */
  private async matchLabels(owner: string, name: string, wanted: string[]): Promise<string[]> {
    // agent-build is the owner's own word that a feature may be built, and these writes post as the owner (an admin): so the
    // owner adds it on GitHub itself, never through a tool an agent holds.
    if (wanted.some((l) => l.trim().toLowerCase() === "agent-build")) throw new GitHubRefused("agent-build is the owner's label: add it on GitHub, not through this tool");
    const existing = await this.labels(owner, name);
    const hits = wanted.map((l) => existing.find((e) => e.toLowerCase() === l.trim().toLowerCase()));
    const missing = wanted.filter((_, i) => !hits[i]);
    if (missing.length) throw new GitHubRefused(`${owner}/${name} has no label ${missing.map((m) => `"${m}"`).join(", ")}; its labels: ${existing.slice(0, 40).join(", ") || "(none)"}`);
    return hits as string[];
  }

  private async labels(owner: string, name: string): Promise<string[]> {
    const existing: string[] = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await this.request<{ name: string }[]>("GET", `/repos/${owner}/${name}/labels`, { query: { per_page: 100, page } });
      existing.push(...batch.map((l) => l.name));
      if (batch.length < 100) break;
    }
    return existing;
  }

  /** Changes an issue: replace its body (signed by `agent`), close/reopen, add or remove labels and assignees (PRs take labels and assignees only). A body replaces only the body of an AidenHQ-written issue that already holds the new body's opening marker comment. Labels must exist. Everything is checked before the first write; each change made is reported. */
  async updateIssue(ref: Ref, input: { body?: string; state?: "open" | "closed"; reason?: "completed" | "not_planned"; addLabels?: string[]; removeLabels?: string[]; addAssignees?: string[]; removeAssignees?: string[] }, agent = "AidenHQ"): Promise<unknown> {
    const base = `/repos/${ref.owner}/${ref.repo}/issues/${ref.number}`;
    const issue = await this.request<GhIssue>("GET", base);
    if (input.state && issue.pull_request) throw new GitHubRefused("pull requests aren't closed or reopened from here");
    if (input.body !== undefined && issue.pull_request) throw new GitHubRefused("a pull request's text isn't replaced from here");
    // A body is replaced only on an issue AidenHQ wrote (it ends with the AidenHQ footer) whose first line is the new body's marker (its first line, an HTML comment): a refresh never overwrites someone else's issue.
    const marker = input.body === undefined ? undefined : /^<!-- [^\n]+ -->$/.exec(input.body.split("\n")[0]!.trim())?.[0];
    if (input.body !== undefined && !(marker && hasFooter(issue.body ?? "") && (issue.body ?? "").split("\n")[0]!.trim() === marker)) throw new GitHubRefused(`#${ref.number} isn't an AidenHQ issue holding the marker line that opens the new body (an HTML comment); its text isn't replaced`);
    const current = labelNames(issue);
    const add = input.addLabels?.length ? await this.matchLabels(ref.owner, ref.repo, input.addLabels) : [];
    const remove = (input.removeLabels ?? []).map((l) => current.find((c) => c.toLowerCase() === l.trim().toLowerCase())).filter((l): l is string => Boolean(l));
    const done: string[] = [];
    const w = await this.on({ repo: `${ref.owner}/${ref.repo}` }, "issue");
    if (input.body !== undefined) await w.request("PATCH", base, { body: { body: withFooter(input.body, agent) } }), done.push("replaced the body");
    if (add.length) await w.request("POST", `${base}/labels`, { body: { labels: add } }), done.push(`added labels ${add.join(", ")}`);
    for (const l of remove) await w.request("DELETE", `${base}/labels/${encodeURIComponent(l)}`), done.push(`removed label ${l}`);
    if (input.addAssignees?.length) await w.request("POST", `${base}/assignees`, { body: { assignees: input.addAssignees } }), done.push(`assigned ${input.addAssignees.join(", ")}`);
    if (input.removeAssignees?.length) await w.request("DELETE", `${base}/assignees`, { body: { assignees: input.removeAssignees } }), done.push(`unassigned ${input.removeAssignees.join(", ")}`);
    if (input.state && input.state !== issue.state) {
      await w.request("PATCH", base, { body: { state: input.state, ...(input.state === "closed" ? { state_reason: input.reason ?? "completed" } : {}) } });
      done.push(input.state === "closed" ? `closed as ${(input.reason ?? "completed").replace("_", " ")}` : "reopened");
    }
    const after = await this.request<GhIssue>("GET", base);
    return { url: after.html_url, state: after.state, labels: labelNames(after), assignees: after.assignees?.map((a) => a.login), done: done.length ? done : ["nothing to change"] };
  }

  /** A comment review as the owner, signed by `agent`, with optional line comments. Never an approval or change request: an agent's review mustn't satisfy branch protection as the owner's. */
  async review(ref: Ref, body: string, agent: string, opts: { comments?: { path: string; line: number; end_line?: number; body: string }[] } = {}): Promise<{ url: string; id: number; state: string }> {
    const base = `/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
    const pr = await this.request<GhPull & { state: string; user?: GhUser; head: { sha: string } }>("GET", base);
    if (pr.state !== "open") throw new GitHubRefused(`${ref.owner}/${ref.repo}#${ref.number} isn't open`);
    if (!body.trim()) throw new GitHubRefused("a review comment needs text");
    const comments = opts.comments?.map((c) => ({ path: c.path, line: c.end_line && c.end_line > c.line ? c.end_line : c.line, side: "RIGHT", ...(c.end_line && c.end_line > c.line ? { start_line: c.line, start_side: "RIGHT" } : {}), body: c.body }));
    // Reviewed at the head we looked at: if someone pushes meanwhile, GitHub refuses rather than reviewing unseen commits.
    const r = await (await this.on({ repo: `${ref.owner}/${ref.repo}` }, "pr")).request<{ id: number; html_url: string; state: string }>("POST", `${base}/reviews`, { body: { event: "COMMENT", commit_id: pr.head.sha, body: withFooter(body, agent), ...(comments?.length ? { comments } : {}) } });
    return { url: r.html_url, id: r.id, state: r.state };
  }

  /** The first comment of the review thread `comment` is in, and the PR's canonical repository (GitHub follows a rename), or a refusal. GitHub takes a reply only on a thread root: a direct read of the comment says whether it's on this PR and, for a reply, which comment it answers, so the top of that chain is the root. */
  private async threadRoot(ref: Ref, comment: number): Promise<{ root: number; owner: string; repo: string }> {
    type Comment = { id: number; pull_request_url: string; in_reply_to_id?: number | null };
    // The PR's own answer names its canonical repository: a saved URL from before a rename still resolves, and the reply is posted under the current name.
    const pr = await this.request<{ url: string }>("GET", `/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`);
    const canonical = pr.url.match(new RegExp(`^${API}/repos/(${NAME})/(${NAME})/pulls/${NUM}$`, "i"));
    if (!canonical) throw new GitHubRefused(`GitHub answered ${ref.owner}/${ref.repo}#${ref.number} with an unexpected URL (${pr.url.slice(0, 200)}): there is no thread to reply on`);
    const [, owner, repo] = canonical as unknown as [string, string, string];
    const read = async (id: number): Promise<Comment> => {
      try {
        return await this.request<Comment>("GET", `/repos/${owner}/${repo}/pulls/comments/${id}`);
      } catch (e) {
        // A 404 is the answer "no such comment here"; a rate limit, a 5xx or a lost connection is not, and is passed on as it is.
        if (e instanceof GitHubHttpError && e.status === 404) throw new GitHubRefused(`comment ${id} isn't a review comment of ${owner}/${repo} (${e.message.slice(0, 240)}): there is no thread to reply on`);
        throw e;
      }
    };
    let current = await read(comment);
    const seen = new Set([comment]);
    // A reply names the comment it answers; walk to the top-level one GitHub takes replies on. A cycle or a very long chain is
    // refused rather than looped on.
    for (let depth = 0; current.in_reply_to_id; depth++) {
      const parent = current.in_reply_to_id;
      if (depth >= 20 || seen.has(parent)) throw new GitHubRefused(`comment ${comment} on ${owner}/${repo}#${ref.number} has a broken reply chain (in_reply_to_id ${parent}): there is no thread root to reply on`);
      seen.add(parent);
      current = await read(parent);
    }
    // The comment's own URL is the pull request it is on, compared with the PR's canonical one (a rename changes both together).
    if (current.pull_request_url.toLowerCase() !== pr.url.toLowerCase()) throw new GitHubRefused(`comment ${comment} is on ${current.pull_request_url}, not ${owner}/${repo}#${ref.number}: there is no thread here to reply on`);
    return { root: current.id, owner, repo };
  }

  async reply(ref: Ref, comment: number, body: string, agent: string): Promise<{ url: string; id: number }> {
    if (!body.trim()) throw new GitHubRefused("a reply needs text");
    const { root, owner, repo } = await this.threadRoot(ref, comment);
    const r = await (await this.on({ repo: `${owner}/${repo}` }, "pr")).request<{ id: number; html_url: string }>("POST", `/repos/${owner}/${repo}/pulls/${ref.number}/comments/${root}/replies`, { body: { body: withFooter(body, agent) } });
    return { url: r.html_url, id: r.id };
  }

  async resolveThread(ref: Ref, comment: number): Promise<{ resolved: boolean }> {
    const { root, owner, repo } = await this.threadRoot(ref, comment);
    let after: string | null = null;
    for (let page = 0; page < 10; page++) {
      const d: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: { id: string; comments: { nodes: { fullDatabaseId?: string }[] } }[] } } | null } | null } = await this.graphql("reviewThreads", { owner, name: repo, number: ref.number, after });
      const t = d.repository?.pullRequest?.reviewThreads;
      if (!t) break;
      const thread = t.nodes.find((n) => String(n.comments.nodes[0]?.fullDatabaseId) === String(root));
      if (thread) return { resolved: (await (await this.on({ repo: `${owner}/${repo}` }, "pr")).resolveThreads([thread.id])).length === 1 };
      if (!t.pageInfo.hasNextPage) break;
      after = t.pageInfo.endCursor;
    }
    throw new GitHubRefused(`no review thread with the root comment ${root} on ${owner}/${repo}#${ref.number}`);
  }

  /** Re-runs the failed jobs of a PR's latest workflow runs, or one run; only runs that failed (or were cancelled or timed out) are touched. */
  async rerunFailed(input: { pr?: Ref; run?: { owner: string; repo: string; id: number } }): Promise<unknown> {
    type Run = { id: number; name: string; html_url: string; status: string; conclusion: string | null; head_sha: string; workflow_id: number; created_at: string };
    const failed = (r: Run) => r.status === "completed" && ["failure", "cancelled", "timed_out", "startup_failure"].includes(r.conclusion ?? "");
    let owner: string, repo: string, runs: Run[];
    if (input.run) {
      ({ owner, repo } = input.run);
      runs = [await this.request<Run>("GET", `/repos/${owner}/${repo}/actions/runs/${input.run.id}`)];
    } else if (input.pr) {
      ({ owner, repo } = input.pr);
      const pr = await this.request<GhPull & { head: { sha: string } }>("GET", `/repos/${owner}/${repo}/pulls/${input.pr.number}`);
      const all = (await this.request<{ workflow_runs: Run[] }>("GET", `/repos/${owner}/${repo}/actions/runs`, { query: { head_sha: pr.head.sha, per_page: 100 } })).workflow_runs;
      // The latest run of each workflow: an older failure that already passed on a re-run doesn't count.
      const latest = new Map<number, Run>();
      for (const r of all) if (!latest.has(r.workflow_id) || latest.get(r.workflow_id)!.created_at < r.created_at) latest.set(r.workflow_id, r);
      runs = [...latest.values()];
    } else throw new Error("give a pull request or a workflow run URL");
    const targets = runs.filter(failed);
    const rerun: { name: string; url: string }[] = [];
    for (const r of targets) {
      await (await this.on({ repo: `${owner}/${repo}` }, "actions")).request("POST", `/repos/${owner}/${repo}/actions/runs/${r.id}/rerun-failed-jobs`);
      rerun.push({ name: r.name, url: r.html_url });
    }
    return { repo: `${owner}/${repo}`, rerun, not_failed: runs.filter((r) => !failed(r)).map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion })) };
  }

  async graphql<T>(doc: keyof typeof GRAPHQL, variables: Record<string, unknown>): Promise<T> {
    const res = await this.request<{ data?: T; errors?: { message: string }[] }>("POST", "/graphql", { body: { query: GRAPHQL[doc], variables } });
    if (res.errors?.length || !res.data) throw new Error(`GitHub GraphQL: ${res.errors?.map((e) => e.message).join("; ").slice(0, 300) ?? "no data"}`);
    return res.data;
  }

  async resolveThreads(ids: string[]): Promise<string[]> {
    const res = await this.request<{ data?: Record<string, unknown> | null; errors?: { message: string }[] }>("POST", "/graphql", { body: { query: resolveThreadsDoc(ids.length), variables: Object.fromEntries(ids.map((id, i) => [`t${i}`, id])) } });
    if (!res.data) throw new Error(`GitHub GraphQL: ${res.errors?.map((e) => e.message).join("; ").slice(0, 300) ?? "no data"}`);
    return ids.filter((_, i) => res.data![`t${i}`]);
  }

  private async optional<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: string }> {
    try {
      return { value: await fn() };
    } catch (err) {
      if (err instanceof GitHubNeed || err instanceof GitHubRefused) throw err;
      return { error: (err as Error).message.slice(0, 200) };
    }
  }

  /** Opens an issue as the user, optionally on an org project with a status. Everything refusable (org, project, status, labels) is checked before the issue exists; it can't be undone from here, so a failure after creation is returned with the issue, not thrown: the caller must not retry. */
  async createIssue(input: { repo?: string; title: string; body: string; labels?: string[]; project?: string; status?: string }, agent: string): Promise<IssueCreated> {
    let project: { id: string; title: string; url: string; field?: { id: string; options: { id: string; name: string }[] }; option?: { id: string; name: string }; repos: string[] } | undefined;
    if (input.project) {
      const p = parseProject(input.project);
      const data = await this.graphql<{ organization?: { projectV2?: GhProject | null } | null }>("project", { org: p.org, number: p.number });
      const proj = data.organization?.projectV2;
      if (!proj) throw new Error(`project ${p.number} not found in ${p.org} (or the GitHub sign-in lacks the project scope: reconnect GitHub on the board)`);
      if (proj.closed) throw new GitHubRefused(`project "${proj.title}" is closed`);
      const counts = new Map<string, number>();
      for (const n of proj.items.nodes) {
        const r = n.content?.repository?.nameWithOwner;
        if (r) counts.set(r, (counts.get(r) ?? 0) + 1);
      }
      project = { id: proj.id, title: proj.title, url: proj.url, field: proj.field ?? undefined, repos: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([r]) => r) };
      if (input.status) {
        const options = project.field?.options ?? [];
        project.option = options.find((o) => statusKey(o.name) === statusKey(input.status!));
        if (!project.option) throw new GitHubRefused(`project "${proj.title}" has no status "${input.status}"; its statuses are: ${options.map((o) => o.name).join(", ") || "(no Status field)"}`);
      }
    }

    // Without a repository, the one the project's issues live in.
    const repo = input.repo?.trim().replace(/^https?:\/\/(?:www\.)?github\.com\//, "").replace(/\/$/, "") || project?.repos[0];
    const r = repo?.match(new RegExp(`^(${NAME})/(${NAME})$`));
    if (!r) throw new Error(project ? `name the repository (owner/repo): project "${project.title}" has no issues to take it from` : "name the repository (owner/repo)");
    const [owner, name] = [r[1]!, r[2]!];

    const labels = input.labels?.length ? await this.matchLabels(owner, name, input.labels) : [];

    const issue = await (await this.on({ repo: `${owner}/${name}` }, "issue")).request<GhIssue & { node_id: string }>("POST", `/repos/${owner}/${name}/issues`, { body: { title: input.title, body: withFooter(input.body, agent), ...(labels.length ? { labels } : {}) } });
    const out: IssueCreated = { repo: `${owner}/${name}`, number: issue.number, url: issue.html_url, labels: labelNames(issue), objects: [objectRef({ owner, repo: name, number: issue.number })] };
    if (!project) return out;
    out.project = { title: project.title, url: project.url };
    try {
      // The App adds the issue only where it can read it (its installation on the issue's repo, in the project's own org: the project permission is an org one); an issue in another org's repo goes on the board as the owner.
      const org = parseProject(input.project!).org;
      const board = this.actor ? this : this.with(org.toLowerCase() === owner.toLowerCase() ? await this.access.actorFor({ repo: `${owner}/${name}` }, "project") : await this.access.actorByKey("owner"));
      const added = await board.graphql<{ addProjectV2ItemById: { item: { id: string } } }>("addItem", { project: project.id, content: issue.node_id });
      out.project.added = true;
      if (project.option && project.field) {
        await board.graphql("setStatus", { project: project.id, item: added.addProjectV2ItemById.item.id, field: project.field.id, option: project.option.id });
        out.project.status = project.option.name;
      }
    } catch (err) {
      out.project.error = `the issue was opened, but ${out.project.added ? "setting its status" : "adding it to the project"} failed: ${(err as Error).message.slice(0, 200)}. Don't open it again; tell the user.`;
    }
    return out;
  }
}

interface IssueCreated {
  objects: string[];
  repo: string;
  number: number;
  url: string;
  labels: string[];
  project?: { title: string; url: string; added?: boolean; status?: string; error?: string };
}
interface GhProject {
  id: string;
  title: string;
  url: string;
  closed: boolean;
  field?: { id: string; options: { id: string; name: string }[] } | null;
  items: { nodes: { content?: { repository?: { nameWithOwner: string } } | null }[] };
}

interface GhUser {
  login: string;
}
interface GhIssue {
  number: number;
  html_url: string;
  repository_url: string;
  title: string;
  state: string;
  state_reason?: string | null;
  user?: GhUser;
  labels: (string | { name: string })[];
  assignees?: GhUser[];
  milestone?: { title: string } | null;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  body?: string | null;
  comments: number;
  pull_request?: unknown;
}
interface GhComment {
  id: number;
  html_url: string;
  user?: GhUser;
  created_at: string;
  updated_at?: string;
  body?: string | null;
}
interface GhPull {
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  base?: { ref: string };
  head?: { ref: string; sha?: string };
  additions?: number;
  deletions?: number;
  changed_files?: number;
}
interface GhReview {
  id?: number;
  user?: GhUser;
  state: string;
  submitted_at?: string;
  body?: string | null;
}
interface GhStatus {
  context: string;
  state: string;
  description?: string | null;
}
interface GhCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string | null;
  details_url?: string | null;
}

/** The workflow run a check run belongs to, from the `…/actions/runs/<id>/job/<id>` link GitHub gives it. */
const runIdOf = (c: GhCheckRun): number | undefined => {
  const id = (c.details_url ?? c.html_url ?? "").match(/\/actions\/runs\/([1-9][0-9]{0,15})(?:[/?#]|$)/)?.[1];
  return id ? Number(id) : undefined;
};
