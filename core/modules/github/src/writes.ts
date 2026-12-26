import { RepoInput, z } from "@aidenhq/core-sdk";
import { HttpError, NAME, parseRef, rawOf, ref, Refused, reopenFor, request, splitRepo, writtenBy, type GitHub, type IssueStatus, type Ref } from "./client.ts";
import { assertTrusted, maintained } from "./maintainer.ts";
import { publicTerms, signedClean } from "./product.ts";
import { labelNames, threads } from "./reads.ts";
import { cleaned, outside, publicText } from "./scrub.ts";
import { endsLinkingUs } from "./signed.ts";
import { write, type Write } from "./tool.ts";

// The github connection's writes as plans: each decides at intent time the requests the
// kernel checks against the signed arguments (the manifest's `verify`) and sends itself. The kernel signs the text; a
// review is never an approval, so an agent's review never counts as a person's.

// The GraphQL mutations a plan may send besides the issue reopen (client.ts `REOPEN_MUTATION`; the manifest pins `/query`
// to exactly these). A write's result is its last answer, so the project mutations select the issue's number and link back.
export const MUTATIONS = {
  addItem: "mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id content { ... on Issue { number url } } } } }",
  setStatus: "mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id content { ... on Issue { number url } } } } }",
  resolve: "mutation($thread: ID!) { resolveReviewThread(input: { threadId: $thread }) { thread { id isResolved } } }",
} as const;

type Issue = { number: number; node_id?: string; html_url: string; state: string; status?: IssueStatus; body?: string | null; user?: { login: string }; labels: (string | { name: string })[]; pull_request?: unknown; performed_via_github_app?: { id: number } | null };

/** "🔍  Triage" and "triage" are the same status. */
const statusKey = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The repository's own labels, with their exact names, for what the agent wrote; refuses one that doesn't exist (GitHub would
 *  create it) and the owner's agent-build label. */
async function matchLabels(gh: GitHub, owner: string, name: string, wanted: string[]): Promise<string[]> {
  if (wanted.some((l) => l.trim().toLowerCase() === "agent-build")) throw new Refused("agent-build is the owner's label: add it on GitHub, not through this tool");
  const existing: string[] = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await gh.get<{ name: string }[]>(`/repos/${owner}/${name}/labels`, { per_page: 100, page });
    existing.push(...batch.map((l) => l.name));
    if (batch.length < 100) break;
  }
  const hits = wanted.map((l) => existing.find((e) => e.toLowerCase() === l.trim().toLowerCase()));
  const missing = wanted.filter((_, i) => !hits[i]);
  if (missing.length) throw new Refused(`${owner}/${name} has no label ${missing.map((m) => `"${m}"`).join(", ")}; its labels: ${existing.slice(0, 40).join(", ") || "(none)"}`);
  return hits.filter((h): h is string => Boolean(h));
}

function parseProject(url: string): { org: string; number: number } {
  const m = url.trim().match(new RegExp(`^(?:(?:https?://)?(?:www\\.)?github\\.com/)?orgs/(${NAME})/projects/([1-9][0-9]{0,9})(?:[/?#].*)?$`));
  if (!m) throw new Refused("give an organization project URL (https://github.com/orgs/owner/projects/16); user projects aren't supported");
  return { org: m[1] ?? "", number: Number(m[2]) };
}

type ProjectMeta = { id: string; title: string; url: string; closed: boolean; field?: { id: string; options: { id: string; name: string }[] } | null; items: { nodes: { content?: { repository?: { nameWithOwner: string } } | null }[] } };

/** The project an issue goes on, its Status option, and the repository its issues mostly live in. */
async function projectFor(gh: GitHub, url: string, status: string | undefined) {
  const p = parseProject(url);
  const d = await gh.graphql<{ organization?: { projectV2?: ProjectMeta | null } | null }>("project_meta", { org: p.org, number: p.number });
  const proj = d.organization?.projectV2;
  if (!proj) throw new Refused(`project ${p.number} not found in ${p.org} (or the GitHub sign-in lacks the project scope: reconnect GitHub on the board)`);
  if (proj.closed) throw new Refused(`project "${proj.title}" is closed`);
  const counts = new Map<string, number>();
  for (const n of proj.items.nodes) {
    const r = n.content?.repository?.nameWithOwner;
    if (r) counts.set(r, (counts.get(r) ?? 0) + 1);
  }
  const options = proj.field?.options ?? [];
  const option = status ? options.find((o) => statusKey(o.name) === statusKey(status)) : undefined;
  if (status && !option) throw new Refused(`project "${proj.title}" has no status "${status}"; its statuses are: ${options.map((o) => o.name).join(", ") || "(no Status field)"}`);
  return { id: proj.id, title: proj.title, field: proj.field ?? undefined, option, repos: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([r]) => r) };
}

/** The first comment of the review thread `comment` is in, on the PR's canonical repository (GitHub follows a rename). */
async function threadRoot(gh: GitHub, r: Ref, comment: number): Promise<{ root: number; owner: string; repo: string }> {
  type Comment = { id: number; pull_request_url: string; in_reply_to_id?: number | null };
  const pr = await gh.get<{ url: string }>(`/repos/${r.owner}/${r.repo}/pulls/${r.number}`);
  const canonical = /\/repos\/([^/]+)\/([^/]+)\/pulls\/\d+$/i.exec(pr.url);
  if (!canonical) throw new Refused(`GitHub answered ${r.owner}/${r.repo}#${r.number} with an unexpected URL (${pr.url.slice(0, 200)}): there is no thread to reply on`);
  const owner = canonical[1] ?? "";
  const repo = canonical[2] ?? "";
  const readOne = async (id: number): Promise<Comment> => {
    try {
      return await gh.get<Comment>(`/repos/${owner}/${repo}/pulls/comments/${id}`);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) throw new Refused(`comment ${id} isn't a review comment of ${owner}/${repo}: there is no thread to reply on`);
      throw e;
    }
  };
  let current = await readOne(comment);
  const seen = new Set([comment]);
  // A reply names the comment it answers: walk to the top-level one GitHub takes replies on; a cycle or a long chain is refused.
  for (let depth = 0; current.in_reply_to_id; depth++) {
    const parent = current.in_reply_to_id;
    if (depth >= 20 || seen.has(parent)) throw new Refused(`comment ${comment} on ${owner}/${repo}#${r.number} has a broken reply chain: there is no thread root to reply on`);
    seen.add(parent);
    current = await readOne(parent);
  }
  if (current.pull_request_url.toLowerCase() !== pr.url.toLowerCase()) throw new Refused(`comment ${comment} is on ${current.pull_request_url}, not ${owner}/${repo}#${r.number}: there is no thread here to reply on`);
  return { root: current.id, owner, repo };
}

const RUN_URL = /^(?:https?:\/\/(?:www\.)?github\.com\/)?([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/actions\/runs\/([1-9][0-9]{0,15})(?:[/?#].*)?$/;
type Run = { id: number; name: string; html_url: string; status: string; conclusion: string | null; workflow_id: number; created_at: string };
// A run whose jobs never started (startup_failure) has nothing to re-run: GitHub answers 403 "This workflow run cannot be retried".
const failed = (r: Run) => r.status === "completed" && ["failure", "cancelled", "timed_out"].includes(r.conclusion ?? "");

const issueInput = z.object({
  repo: RepoInput.optional().describe("owner/repo, or its GitHub address; optional when `project` is given"),
  title: z.string().min(1).max(256),
  body: z.string().min(1).max(60_000),
  labels: z.array(z.string().min(1).max(100)).max(10).optional(),
  project: z.string().max(500).optional().describe("Organization project URL, e.g. https://github.com/orgs/acme/projects/16/views/17"),
  status: z.string().max(100).optional().describe("The project's Status to set, e.g. Triage"),
});

const updateInput = z.object({
  ...ref,
  body: z.string().max(60_000).optional().describe("The issue's whole new body: it replaces the old one"),
  state: z.enum(["open", "closed"]).optional(),
  reason: z.enum(["completed", "not_planned"]).optional().describe("Why it's closed; completed by default"),
  add_labels: z.array(z.string().min(1).max(100)).max(10).optional(),
  remove_labels: z.array(z.string().min(1).max(100)).max(10).optional(),
  add_assignees: z.array(z.string().min(1).max(39)).max(10).optional().describe("GitHub logins"),
  remove_assignees: z.array(z.string().min(1).max(39)).max(10).optional().describe("GitHub logins"),
});

// A GitHub thread is outside the instance: the comment text of every post that lands in one has the instance's hosts, home
// paths, addresses and any credential taken out before it is signed (`args`, `cleaned`), and a plan refuses any that is
// left (`outside`, the backstop for instance details). The repo and a line comment's path anchor
// the post and are not read.

export const writes: Record<string, Write> = {
  github_issue_comment: write(
    "Post a comment, as AidenHQ's GitHub App where it is installed with the Issues permission (else as the owner) and signed by you, on a GitHub issue or pull request. Markdown body; it can't be edited or deleted from here. On the product repo (the github_product_repo setting) and the maintained repos (the maintainer_repos setting; refused there while the issue's fix label is untrusted) owner data (names, emails, hosts, IPs, account and chat ids, uuids, credentials) is replaced with `[redacted]` before it is sent, and a form the rewrite can't reach refuses the whole comment.",
    z.object({ ...ref, body: z.string().min(1).max(60_000) }),
    async (a, { gh, ctx }) => {
      const r = parseRef(a);
      const p = await publicTerms(ctx);
      const slug = `${r.owner}/${r.repo}`;
      const listed = (await maintained(ctx)).find((m) => m.repo.toLowerCase() === slug.toLowerCase());
      // A maintained repo's issue is public text too, and it is refused while the issue's fix label is untrusted.
      if (listed) {
        signedClean(a.body, p.terms.filter((t) => t.toLowerCase() !== listed.owner.toLowerCase()), "comment");
        await assertTrusted(gh, listed, r.number);
      } else if (p.repo === slug.toLowerCase()) signedClean(a.body, p.terms, "comment");
      outside(a.body, "comment");
      return { requests: [request("POST", `/repos/${r.owner}/${r.repo}/issues/${r.number}/comments`, { body: a.body })] };
    },
    async (a, { gh, ctx }, recheck) => {
      const r = parseRef(a);
      const slug = `${r.owner}/${r.repo}`.toLowerCase();
      const listed = (await maintained(ctx)).find((m) => m.repo.toLowerCase() === slug);
      // Right before sending, after any wait for approval: the issue's fix label must still be trusted.
      if (recheck) {
        if (listed) await assertTrusted(gh, listed, r.number);
        return a;
      }
      const p = await publicTerms(ctx);
      const body = cleaned(a.body);
      if (listed) return { ...a, body: publicText(body, p.terms.filter((t) => t.toLowerCase() !== listed.owner.toLowerCase()), "comment") };
      return p.repo === slug ? { ...a, body: publicText(body, p.terms, "comment") } : { ...a, body };
    },
  ),
  github_issue_create: write(
    "Open a new GitHub issue, signed by you, optionally adding it to an organization project with a status (e.g. Triage). Labels must already exist in the repository. Without `repo`, it goes to the repository the project's issues live in. Call it once: if adding it to the project fails, the issue still exists.",
    issueInput,
    async (a, { gh }) => {
      outside(a.title, "issue title");
      outside(a.body, "issue");
      if (a.status && !a.project) throw new Refused("a status needs a project");
      const project = a.project ? await projectFor(gh, a.project, a.status) : undefined;
      const repo = a.repo?.trim() || project?.repos[0];
      if (!repo) throw new Refused(project ? `name the repository (owner/repo): project "${project.title}" has no issues to take it from` : "name the repository (owner/repo)");
      const { owner, name } = splitRepo(repo);
      const requests = [request("POST", `/repos/${owner}/${name}/issues`, { title: a.title, body: a.body, ...(a.labels?.length ? { labels: a.labels } : {}) })];
      if (project) {
        requests.push(request("POST", "/graphql", { query: MUTATIONS.addItem, variables: { project: project.id, content: { $ref: "0#/node_id" } } }));
        if (project.option && project.field) requests.push(request("POST", "/graphql", { query: MUTATIONS.setStatus, variables: { project: project.id, item: { $ref: "1#/data/addProjectV2ItemById/item/id" }, field: project.field.id, option: project.option.id } }));
      }
      return { requests };
    },
    // The text cleaned, and the labels as the repository spells them, so what is recorded is exactly what goes on the issue.
    async (raw, { gh }) => {
      const a = { ...raw, title: cleaned(raw.title), body: cleaned(raw.body) };
      if (!a.labels?.length) return a;
      const repo = a.repo?.trim() || (a.project ? (await projectFor(gh, a.project, a.status)).repos[0] : undefined);
      if (!repo) return a;
      const { owner, name } = splitRepo(repo);
      return { ...a, labels: await matchLabels(gh, owner, name, a.labels) };
    },
  ),
  github_issue_update: write(
    "Change a GitHub issue: replace its body (signed by you; only on an issue AidenHQ wrote whose first line is the new body's marker, an HTML comment), close it (as completed or not planned) or reopen it, add or remove labels, assign or unassign people. Reopening a Done-status issue this account cannot choose a status on uses GitHub's reopen; an account that can neither choose a status nor reopen is refused. Labels and assignees also work on pull requests; closing one or replacing its text doesn't. Labels must already exist.",
    updateInput,
    async (a, { gh, ctx }) => {
      if (a.body !== undefined) outside(a.body, "issue");
      const r = parseRef(a);
      const base = `/repos/${r.owner}/${r.repo}/issues/${r.number}`;
      const read = await rawOf(gh, base);
      // as: GitHub's documented issue answer.
      const issue = read.body as Issue;
      if (a.state && issue.pull_request) throw new Refused("pull requests aren't closed or reopened from here");
      if (a.body !== undefined && issue.pull_request) throw new Refused("a pull request's text isn't replaced from here");
      // A refresh never overwrites someone else's issue: only an AidenHQ-signed one opening with the new body's marker line.
      const marker = a.body === undefined ? undefined : /^<!-- [^\n]+ -->$/.exec((a.body.split("\n")[0] ?? "").trim())?.[0];
      // Opened by this connection's own account (anyone can type a signature), signed and opening with the marker. Its App
      // (`performed_via_github_app`) or its sign-in, whichever identity this read went as.
      const mine = a.body === undefined || (await writtenBy(gh, issue));
      if (a.body !== undefined && !(mine && marker && endsLinkingUs(issue.body ?? "") && (issue.body ?? "").split("\n")[0]?.trim() === marker)) throw new Refused(`#${r.number} isn't an AidenHQ issue holding the marker line that opens the new body (an HTML comment); its text isn't replaced`);
      const current = labelNames(issue);
      const remove = (a.remove_labels ?? []).map((l) => current.find((c) => c.toLowerCase() === l.trim().toLowerCase())).filter((l): l is string => Boolean(l));
      const reopen = a.state === "open" && issue.state !== "open" ? await reopenFor(gh, ctx, { owner: r.owner, name: r.repo, number: r.number, status: issue.status, nodeId: issue.node_id, app: read.app }) : undefined;
      if (reopen?.rule === "none") throw new Refused(`this account cannot reopen #${r.number}: it cannot choose an issue status and cannot reopen the issue`);
      const patch: Record<string, unknown> = {};
      if (a.body !== undefined) patch["body"] = a.body;
      if (a.state === "closed" && issue.state !== "closed") Object.assign(patch, { state: "closed", state_reason: a.reason ?? "completed" });
      if (reopen?.rule === "ignore" || reopen?.rule === "backlog") Object.assign(patch, reopen.body);
      // A pull request's label write needs `pull_requests` too; an ordinary issue's needs only `issues`.
      const labelPermissions = issue.pull_request ? ["issues", "pull_requests"] : ["issues"];
      const requests = [];
      if (Object.keys(patch).length) requests.push(request("PATCH", base, patch));
      if (a.add_labels?.length) requests.push(request("POST", `${base}/labels`, { labels: a.add_labels }, labelPermissions));
      for (const l of remove) requests.push(request("DELETE", `${base}/labels/${encodeURIComponent(l)}`, undefined, labelPermissions));
      if (a.add_assignees?.length) requests.push(request("POST", `${base}/assignees`, { assignees: a.add_assignees }));
      if (a.remove_assignees?.length) requests.push(request("DELETE", `${base}/assignees`, { assignees: a.remove_assignees }));
      if (reopen?.rule === "reopen") requests.push(request("POST", "/graphql", reopen.request));
      if (!requests.length) throw new Refused(`nothing to change on #${r.number}`);
      if (requests.length > 10) throw new Refused(`that is ${requests.length} changes in one call, over the 10 a write may make: split it`);
      return { requests };
    },
    async (raw, { gh }) => {
      const a = raw.body === undefined ? raw : { ...raw, body: cleaned(raw.body) };
      if (!a.add_labels?.length) return a;
      const r = parseRef(a);
      return { ...a, add_labels: await matchLabels(gh, r.owner, r.repo, a.add_labels) };
    },
  ),
  github_pr_review: write(
    "Post a comment review on an open or merged pull request, signed by you, optionally with line comments (`comments`, on lines the pull request changes). Never an approval or a change request: your review must never count as a person's. The review is pinned to the commit you reviewed (`commit_id`; refused when the pull request has already moved on, else the current head): a push after that leaves the review on that commit, where GitHub shows its line comments as outdated.",
    z.object({
      ...ref,
      event: z.enum(["comment"]),
      body: z.string().min(1).max(60_000).describe("Review text"),
      comments: z.array(z.object({ path: z.string().min(1).max(500), line: z.number().int().min(1), end_line: z.number().int().min(1).optional(), body: z.string().min(1).max(9000) })).max(50).optional().describe("Line comments on the new side of the diff; end_line makes a range"),
      commit_id: z.string().regex(/^[0-9a-f]{40}$/).optional().describe("The head commit you reviewed (head_sha from github_issue_read): refused when the pull request moved since; left out, the current head"),
      base: z.string().min(1).max(255).optional().describe("The base branch you reviewed against: refused when the pull request was retargeted since"),
    }),
    async (a) => {
      const r = parseRef(a);
      if (!a.commit_id) throw new Refused("the review is pinned to the commit read before review: call it again");
      outside(a.body, "review");
      for (const c of a.comments ?? []) outside(c.body, "review comment");
      const comments = a.comments?.map((c) => ({ path: c.path, line: c.end_line && c.end_line > c.line ? c.end_line : c.line, side: "RIGHT", ...(c.end_line && c.end_line > c.line ? { start_line: c.line, start_side: "RIGHT" } : {}), body: c.body }));
      return { requests: [request("POST", `/repos/${r.owner}/${r.repo}/pulls/${r.number}/reviews`, { event: "COMMENT", commit_id: a.commit_id, body: a.body, ...(comments?.length ? { comments } : {}) })] };
    },
    async (a, { gh }) => {
      const r = parseRef(a);
      const pr = await gh.get<{ state: string; merged?: boolean; head: { sha: string }; base: { ref: string } }>(`/repos/${r.owner}/${r.repo}/pulls/${r.number}`);
      // A review of a merged PR is allowed (a backtest of a reviewer on past work); one closed unmerged is not.
      if (pr.state !== "open" && pr.merged !== true) throw new Refused(`${r.owner}/${r.repo}#${r.number} isn't open or merged`);
      if (a.commit_id && a.commit_id !== pr.head.sha) throw new Refused(`${r.owner}/${r.repo}#${r.number} moved to ${pr.head.sha.slice(0, 7)} since ${a.commit_id.slice(0, 7)}: read its new changes and review again`);
      if (a.base !== undefined && a.base !== pr.base.ref) throw new Refused(`${r.owner}/${r.repo}#${r.number} now targets ${pr.base.ref}, not ${a.base}: review its change against the new base`);
      return { ...a, commit_id: pr.head.sha, body: cleaned(a.body), ...(a.comments ? { comments: a.comments.map((c) => ({ ...c, body: cleaned(c.body) })) } : {}) };
    },
  ),
  github_pr_line_comment: write(
    "Post one line comment, signed by you, on a line a pull request changes (`path`, `line`; `end_line` makes a range), pinned to the commit you reviewed (`commit_id`); with no `line`, a comment on the whole file (a changed file's line the diff doesn't show). It stands on its own: a line GitHub can't place on the diff refuses this comment alone. Owner data is taken out before it is sent.",
    z.object({
      ...ref,
      path: z.string().min(1).max(500),
      line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
      body: z.string().min(1).max(8000),
      commit_id: z.string().regex(/^[0-9a-f]{40}$/).describe("The head commit the comment is on (head_sha from github_issue_read)"),
    }),
    async (a) => {
      const r = parseRef(a);
      outside(a.body, "line comment");
      if (a.line === undefined) {
        if (a.end_line !== undefined) throw new Refused("end_line needs line: a file comment has no range");
        return { requests: [request("POST", `/repos/${r.owner}/${r.repo}/pulls/${r.number}/comments`, { commit_id: a.commit_id, path: a.path, subject_type: "file", body: a.body })] };
      }
      const range = a.end_line && a.end_line > a.line;
      return { requests: [request("POST", `/repos/${r.owner}/${r.repo}/pulls/${r.number}/comments`, { commit_id: a.commit_id, path: a.path, line: range ? a.end_line : a.line, side: "RIGHT", ...(range ? { start_line: a.line, start_side: "RIGHT" } : {}), body: a.body })] };
    },
    async (a) => ({ ...a, body: cleaned(a.body) }),
  ),
  github_pr_thread_reply: write(
    "Reply on a pull request's review thread (`comment`: the thread's first comment id, from github_pr_threads), signed by you. Answer a reviewer's comment: \"fixed in <commit>: <what changed>\" or \"declined: <reason, file:line>\". It does not resolve the thread (github_pr_thread_resolve does). Owner data is taken out before it is sent.",
    z.object({ ...ref, comment: z.number().int().min(1), body: z.string().min(1).max(2000) }),
    async (a, { gh, ctx }) => {
      const r = parseRef(a);
      signedClean(a.body, (await publicTerms(ctx)).terms, "reply");
      outside(a.body, "reply");
      const { root, owner, repo } = await threadRoot(gh, r, a.comment);
      return { requests: [request("POST", `/repos/${owner}/${repo}/pulls/${r.number}/comments/${root}/replies`, { body: a.body })] };
    },
    async (a, { ctx }) => ({ ...a, body: publicText(cleaned(a.body), (await publicTerms(ctx)).terms, "reply") }),
  ),
  github_pr_thread_resolve: write(
    "Resolve a pull request's review thread (`comment`: the thread's first comment id, from github_pr_threads): a repo may require resolved threads to merge. For a thread whose change was made and pushed, or one answered with a reason (declined, by design) where the repo requires resolved threads to merge; otherwise a declined one stays open for its reviewer.",
    z.object({ ...ref, comment: z.number().int().min(1) }),
    async (a, { gh }) => {
      const r = parseRef(a);
      const { root, owner, repo } = await threadRoot(gh, r, a.comment);
      const thread = (await threads({ owner, repo, number: r.number }, gh)).find((t) => t.comment === root);
      if (!thread) throw new Refused(`no review thread with the root comment ${root} on ${owner}/${repo}#${r.number}`);
      return { requests: [request("POST", "/graphql", { query: MUTATIONS.resolve, variables: { thread: thread.id } })] };
    },
  ),
  github_rerun_failed: write(
    "Re-run the failed jobs of GitHub Actions runs: for a pull request, its latest runs that failed; or one workflow run by URL (https://github.com/owner/repo/actions/runs/123). Only when the user asked.",
    z.object({ ...ref, run_url: z.string().max(500).optional().describe("A workflow run URL, instead of a pull request") }),
    async (a, { gh }) => {
      let owner: string;
      let repo: string;
      let runs: Run[];
      if (a.run_url) {
        const m = RUN_URL.exec(a.run_url.trim());
        if (!m) throw new Refused("give a workflow run URL (https://github.com/owner/repo/actions/runs/123)");
        owner = m[1] ?? "";
        repo = m[2] ?? "";
        runs = [await gh.get<Run>(`/repos/${owner}/${repo}/actions/runs/${m[3]}`)];
      } else {
        const r = parseRef(a);
        ({ owner, repo } = r);
        const pr = await gh.get<{ head: { sha: string } }>(`/repos/${owner}/${repo}/pulls/${r.number}`);
        const all = (await gh.get<{ workflow_runs: Run[] }>(`/repos/${owner}/${repo}/actions/runs`, { head_sha: pr.head.sha, per_page: 100 })).workflow_runs;
        // The latest run of each workflow: an older failure that already passed on a re-run doesn't count.
        const latest = new Map<number, Run>();
        for (const run of all) if ((latest.get(run.workflow_id)?.created_at ?? "") < run.created_at) latest.set(run.workflow_id, run);
        runs = [...latest.values()];
      }
      const targets = runs.filter(failed);
      if (!targets.length) throw new Refused(`no failed run to re-run on ${owner}/${repo}: ${runs.map((r) => `${r.name} ${r.status}${r.conclusion ? ` ${r.conclusion}` : ""}`).join(", ") || "no runs"}`);
      return { requests: targets.map((r) => request("POST", `/repos/${owner}/${repo}/actions/runs/${r.id}/rerun-failed-jobs`)) };
    },
  ),
};
