// What ship's watch loop (modules/ship/service/src/loop.ts) reads and does on GitHub through this service with ship's own module token (the kernel vouches for it, GET /v1/whoami); the owner's sign-in stays here. Every route is ship's alone:
//   POST /internal/ship/gh       {method, path, body?, deadline?} -> {status, body} | {thrown: {message, cause}}: one background GitHub call from a fixed list (reads, check re-runs, update-branch, closing an abandoned PR, its comment) on a repo the fleet merges in; no merge. Writes go as the actor its row's op picks (client.ts actorFor); REST reads as the App where it can read the repo (readerFor); a head's check-run list (filter=latest) comes from the change feed's snapshot while fresh and holding every run the request's `covers` names. POST /graphql is OPEN_PRS_QUERY with ship's {owner, repo, after}, never a query of ship's, read as the repo's merge actor (merge and repair decisions read mergeStateStatus and code-owner reviewers as GitHub shows them to the merging identity).
//   POST /internal/ship/sweep    {repo} -> {deleted, kept}: the daily branch sweep (branch-sweep.ts), the only branch delete ship asks for
//   POST /internal/ship/decision {repo, number, head, pr?, main?, deadline?} -> a PR's round decision (merges.ts decision); `deadline`: its reads refuse past it (rate_limited) instead of waiting; `pr` and `main` are the list read's node and default branch so the PR isn't read again; `stackedOn`: the open PR whose branch is its base
//   GET  /internal/ship/openers  -> pr-tasks.json: which task opened each PR
import type { IncomingMessage, ServerResponse } from "node:http";
import { withBranch } from "./branch-lock.ts";
import { ROLLUP_FIELDS } from "./aidenhq-sdk/checks.ts";
import { REVIEWS_FIELDS } from "./merge-gate.ts";
import { sweep } from "./branch-sweep.ts";
import { readPrTasks } from "./pr-tasks.ts";
import { commentsAsk, type CommentsAsk } from "./member-comments.ts";
import type { Op } from "../../connections/github-mcp/src/client.ts";

type Gh = (method: string, path: string, body?: unknown, o?: { background?: boolean; deadline?: number }) => Promise<{ status: number; body: any }>;
type Json = any;
const REPO = "([\\w.-]+/[\\w.-]+)";
const CALLS: [string, RegExp, ((b: Json) => boolean)?, Op?][] = [
  ["GET", new RegExp(`^/repos/${REPO}/commits/[0-9a-f]{4,40}/check-runs\\?[\\w=&]*$`)],
  ["GET", new RegExp(`^/repos/${REPO}/actions/workflows/[\\w.-]+\\.ya?ml/runs\\?head_sha=[0-9a-f]{40}&per_page=\\d{1,3}$`)],
  ["GET", new RegExp(`^/repos/${REPO}/actions/jobs/\\d+$`)],
  ["POST", new RegExp(`^/repos/${REPO}/actions/jobs/\\d+/rerun$`), undefined, "actions"],
  ["POST", new RegExp(`^/repos/${REPO}/actions/runs/\\d+/rerun-failed-jobs$`), undefined, "actions"],
  ["GET", new RegExp(`^/repos/${REPO}/actions/runs/\\d+/jobs$`)],
  ["GET", new RegExp(`^/repos/${REPO}/pulls/\\d+$`)],
  // A close carries the task it was decided for (expectTask): the route re-reads ownership under the branch lock and skips a PR a
  // successor took over while the cleanup waited.
  ["PATCH", new RegExp(`^/repos/${REPO}/pulls/\\d+$`), (b) => b?.state === "closed" && Object.keys(b).every((k) => k === "state" || k === "expectTask") && (b.expectTask === undefined || typeof b.expectTask === "string"), "pr"],
  ["POST", new RegExp(`^/repos/${REPO}/issues/\\d+/comments$`), (b) => typeof b?.body === "string" && Object.keys(b).length === 1, "issue"],
  ["PUT", new RegExp(`^/repos/${REPO}/pulls/\\d+/update-branch$`), undefined, "update_branch"],
  ["GET", new RegExp(`^/repos/${REPO}/compare/[0-9a-f]{4,40}\\.\\.\\.[0-9a-f]{4,40}$`)],
  ["GET", new RegExp(`^/repos/${REPO}/git/ref/heads/[\\w./-]+$`)],
  ["GET", new RegExp(`^/repos/${REPO}/branches/[\\w./-]+$`)],
  ["GET", new RegExp(`^/repos/${REPO}/check-runs/\\d+$`)],
  ["GET", new RegExp(`^/repos/${REPO}/collaborators/[\\w-]+/permission$`)],
  ["POST", new RegExp(`^/repos/${REPO}/issues/\\d+/assignees$`), (b) => Array.isArray(b?.assignees) && Object.keys(b).length === 1, "issue"],
  ["DELETE", new RegExp(`^/repos/${REPO}/issues/\\d+/assignees$`), (b) => Array.isArray(b?.assignees) && Object.keys(b).length === 1, "issue"],
  ["GET", new RegExp(`^/repos/${REPO}/git/trees/[\\w.-]+\\?recursive=1$`)],
  ["GET", new RegExp(`^/repos/${REPO}/git/blobs/[0-9a-f]{40}$`)],
  ["POST", new RegExp(`^/repos/${REPO}/actions/workflows/[\\w.-]+\\.ya?ml/dispatches$`), (b) => typeof b?.ref === "string" && b.return_run_details === true && Object.keys(b).every((k) => k === "ref" || k === "return_run_details" || (k === "inputs" && typeof b.inputs === "object" && !Array.isArray(b.inputs))), "actions"],
  ["GET", new RegExp(`^/repos/${REPO}/actions/runs/\\d+$`)],
];
/** The loop's one GraphQL read: a repo's open PRs (a page) with checks, and its default branch's. Ship names only the variables, so no other query runs on the owner's sign-in. */
export const OPEN_PRS_QUERY = `query($owner: String!, $repo: String!, $after: String, $first: Int!) {
  repository(owner: $owner, name: $repo) {
    defaultBranchRef { name target { oid ... on Commit { ${ROLLUP_FIELDS} } } }
    pullRequests(states: OPEN, first: $first, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number url title createdAt isDraft mergeable mergeStateStatus reviewDecision isInMergeQueue ${REVIEWS_FIELDS} reviewRequests(first: 10) { nodes { asCodeOwner requestedReviewer { __typename ... on Team { combinedSlug } ... on User { login } } } } isCrossRepository headRepository { nameWithOwner } headRefName headRefOid baseRefName authorAssociation author { __typename login } maintainerCanModify labels(first: 30) { nodes { name } } assignees(first: 10) { nodes { login } } timelineItems(last: 30, itemTypes: [LABELED_EVENT, UNLABELED_EVENT, ISSUE_COMMENT]) { nodes { __typename ... on LabeledEvent { id createdAt actor { __typename login } label { name } } ... on UnlabeledEvent { id createdAt actor { __typename login } label { name } } ... on IssueComment { id createdAt author { __typename login } body } } } commits(last: 1) { nodes { commit { ${ROLLUP_FIELDS} } } } }
    }
  }
}`;

export function shipRoutes(o: {
  gh: Gh; decision?: (repo: string, number: number, head: string, view?: { pr: Json; main: { name: string; oid?: string; rollup?: Json }; stackedOn?: number; comments?: CommentsAsk }) => Promise<unknown>; cacheDir: string;
  checkRuns?: (repo: string, sha: string) => Json[] | undefined;
  actorFor: (repo: string, op: Op) => Promise<{ rest: Gh; graphql: (query: string, vars: Record<string, unknown>, o?: { background?: boolean }) => Promise<Json>; mutate: (name: "UPDATE_REFS", vars: Record<string, unknown>, o?: { deadline?: number }) => Promise<{ status: number; body: any }> }>;
  log?: (msg: string, f?: Record<string, unknown>) => void;
  allowed: (repo: string) => boolean;
  isShip: (authorization: string) => Promise<boolean | undefined>;
  /** client.ts withReadDeadline: the decision's reads refuse past ship's deadline rather than wait out a rate limit it stopped waiting for. */
  withReadDeadline: <T>(deadline: number, fn: () => T) => T;
}) {
  // A bearer the kernel vouched for is trusted for five minutes: the loop makes a call per check it reads, each one here.
  const vouched = new Map<string, number>();
  const isShip = async (auth: string) => {
    if ((vouched.get(auth) ?? 0) > Date.now()) return true;
    const ok = await o.isShip(auth);
    if (ok) vouched.set(auth, Date.now() + 5 * 60_000); else vouched.delete(auth);
    return ok;
  };
  const send = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body ?? null));
  /** The head branch of a PR on a repo the fleet works (a close's lock is keyed by it), or undefined when unreadable: the call then runs unlocked (a failed read must not hold a cleanup that closes nothing). */
  const prBranch = async (repo: string, number: number) => {
    // ignore: a failed read reads as none
    const r = await o.gh("GET", `/repos/${repo}/pulls/${number}`, undefined, { background: true }).catch(() => undefined);
    return r && r.status < 300 ? String(r.body?.head?.ref ?? "") || undefined : undefined;
  };
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const op = new URL(req.url ?? "/", "http://x").pathname.match(/^\/internal\/ship\/(\w+)$/)?.[1];
    if (!op) return false;
    const ok = await isShip(String(req.headers.authorization ?? ""));
    if (!ok) return send(res, ok === undefined ? 503 : 401, { error: "ship's module token only" }), true;
    try {
      if (op === "openers" && req.method === "GET") return send(res, 200, readPrTasks(o.cacheDir)), true;
      if (req.method !== "POST") return send(res, 405, { error: "POST" }), true;
      let raw = "";
      req.setEncoding("utf8");
      for await (const c of req) { raw += c; if (raw.length > 4_000_000) return send(res, 413, { error: "too large" }), true; }
      const b = JSON.parse(raw || "{}");
      if (op === "gh") {
        const { method, path, deadline } = b;
        const v = b.body?.variables ?? {};
        const read = method === "POST" && path === "/graphql";
        // No `.` or `..` segment (raw or percent-encoded) and no other escape: a path that normalises elsewhere is never sent.
        // The query may carry an encoded slash (a `head=owner:feat/x` filter): it never changes which path GitHub serves.
        const bare = String(path).split("?")[0]!;
        const dotted = bare.split("/").some((seg) => /^(\.|%2e){1,2}$/i.test(seg)) || /%(2e|2f|5c)/i.test(bare) || /%(2e|5c)/i.test(String(path).slice(bare.length));
        const call = dotted ? undefined : CALLS.find(([m, re]) => m === method && re.test(String(path)));
        const repo = read ? `${String(v.owner)}/${String(v.repo)}` : call ? String(path).match(call[1])![1]! : "";
        if ((!call && !read) || (call?.[2] && !call[2](b.body)) || !o.allowed(repo) || (read && ((v.after != null && typeof v.after !== "string") || !Number.isInteger(v.first) || (v.first as number) < 1 || (v.first as number) > 50))) return send(res, 403, { error: `ship may not call ${String(method)} ${String(path).slice(0, 200)}` }), true;
        // `expectTask` is the route's own re-check of ownership, never GitHub's: it is stripped before the call goes out.
        const { expectTask, ...sent } = read ? {} : (b.body ?? {});
        const body = read ? { query: OPEN_PRS_QUERY, variables: { owner: String(v.owner), repo: String(v.repo), after: v.after ?? null, first: v.first } } : b.body === undefined ? undefined : sent;
        // A close runs under the per-branch lock (branch-lock.ts) that publish holds around its push and ownership write: a cleanup in that gap would close what a successor just pushed.
        const branch = method === "PATCH" && b.body?.state === "closed" ? await prBranch(repo, Number(String(path).split("/").at(-1))) : undefined;
        // The recovery's check-run list (filter=latest, a full head sha) is read from the feed's snapshot, page one only, answered whole: a listing never mixes the two sources.
        const listed = method === "GET" ? /^\/repos\/[\w.-]+\/[\w.-]+\/commits\/([0-9a-f]{40})\/check-runs\?filter=latest&per_page=100&page=1$/.exec(String(path)) : null;
        const covers: unknown = b.covers;
        const snap = listed && Array.isArray(covers) && covers.length <= 500 && covers.every((c) => typeof c === "string") ? o.checkRuns?.(repo, listed[1]!) : undefined;
        if (snap && (covers as string[]).every((id) => snap.some((r) => r.node_id === id))) return send(res, 200, { status: 200, body: { total_count: snap.length, check_runs: snap } }), true;
        // A write goes as its row's op's actor; the open-PR read as the repo's merge actor (it decides merges); other reads as the client picks.
        const op: Op | undefined = read ? "merge" : call?.[3];
        const send1 = async () => (op ? (await o.actorFor(repo, op)).rest : o.gh)(method, path, body, { background: true, ...(typeof deadline === "number" ? { deadline } : {}) });
        // A read with ship's deadline is never sent after it (client.ts withReadDeadline): ship stopped waiting there.
        const run = () => (typeof deadline === "number" && (method === "GET" || read) ? o.withReadDeadline(deadline, send1) : send1());
        if (branch) {
          /** Ownership as pr-tasks.json has it once the lock is ours: a successor recorded while this cleanup waited is the PR's task now and its PR isn't the earlier task's to close (the head is unchanged, so no tip read can say so). */
          const moved = (expect: unknown) => {
            if (typeof expect !== "string") return false;
            const rows = Object.entries(readPrTasks(o.cacheDir)).filter(([u]) => u === `https://github.com/${repo.toLowerCase()}/pull/${String(path).split("/").at(-1)}`);
            return rows.some(([, t]) => t.task !== expect);
          };
          try {
            return send(res, 200, await withBranch(repo, decodeURIComponent(branch), async () => {
              if (moved(expectTask)) return { status: 409, body: { skipped: "ownership moved: a successor owns this PR now" } };
              return run();
            })), true;
          }
          catch (e) {
            const cause = (e as { need?: { cause?: string } }).need?.cause ?? (e as { cause?: unknown }).cause;
            return send(res, 200, { thrown: { message: String((e as Error).message ?? e).slice(0, 500), ...(typeof cause === "string" ? { cause } : {}) } }), true;
          }
        }
        try { return send(res, 200, await run()), true; }
        catch (e) {
          const cause = (e as { need?: { cause?: string } }).need?.cause ?? (e as { cause?: unknown }).cause;
          return send(res, 200, { thrown: { message: String((e as Error).message ?? e).slice(0, 500), ...(typeof cause === "string" ? { cause } : {}) } }), true;
        }
      }
      if (op === "sweep") {
        const repo = String(b.repo);
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !o.allowed(repo)) return send(res, 403, { error: `ship may not sweep ${repo.slice(0, 200)}` }), true;
        // The sweep's actor reads and deletes: one identity for the whole sweep (docs/design/github-identity.md).
        try {
          // Ship hung up (it gave up, or restarted for a pause): no further delete starts.
          let gone = res.destroyed;
          res.on("close", () => { if (!res.writableFinished) gone = true; });
          const actor = await o.actorFor(repo, "branch_sweep");
          return send(res, 200, await sweep(repo, { stopped: () => gone, graphql: (q, v) => actor.graphql(q, v, { background: true }), actor: { rest: actor.rest, mutate: actor.mutate }, log: o.log })), true;
        }
        catch (e) { return send(res, 200, { thrown: { message: String((e as Error).message ?? e).slice(0, 500) } }), true; }
      }
      if (op === "decision" && o.decision) {
        const repo = String(b.repo);
        if (!o.allowed(repo)) return send(res, 403, { error: `ship may not read ${repo.slice(0, 200)}` }), true;
        const view = b.pr && typeof b.pr === "object" && b.main && typeof b.main === "object" ? { pr: b.pr, main: { name: String(b.main.name), oid: b.main.oid ? String(b.main.oid) : undefined, rollup: b.main.rollup }, ...(Number.isInteger(b.stackedOn) && b.stackedOn > 0 ? { stackedOn: b.stackedOn } : {}), ...(commentsAsk(b.comments) ? { comments: commentsAsk(b.comments)! } : {}) } : undefined;
        const decide = () => o.decision!(repo, Number(b.number), String(b.head), view);
        return send(res, 200, await (typeof b.deadline === "number" ? o.withReadDeadline(b.deadline, decide) : decide())), true;
      }
      return send(res, 404, { error: "no such operation" }), true;
    } catch (e) {
      return send(res, 500, { error: String((e as Error).message ?? e).slice(0, 300) }), true;
    }
  };
}
