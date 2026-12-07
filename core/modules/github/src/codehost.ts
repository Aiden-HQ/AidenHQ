import { randomUUID } from "node:crypto";
import { z, type HostApi } from "@aidenhq/core-sdk";
import { HttpError, NAME, Refused, request, splitRepo, UNTRUSTED, type GitHub } from "./client.ts";
import { checksOf, decide, MergeState, type Review } from "./merge-rule.ts";
import { publicTerms, signedClean } from "./product.ts";
import { publicText } from "./scrub.ts";
import { read, write, type Ctx, type Read, type Write } from "./tool.ts";

// The code host's pull request writes on the github connection, ported from the legacy github service's PR, merge, close
// and branch kinds. Each is a plan the kernel checks against the manifest's `verify` and sends with the connection's
// credential. A PR opens only from a branch the task may publish (the kernel's `codehost.publish_check`), and records its
// task, so a later push onto it is verified (`codehost:facts`). A merge is decided by the merge rule (merge-rule.ts) at
// intent and bound to that head; its commit message carries this write's own mark, the one thing that proves a lost
// answer delivered (`status`).

const SHA = /^[0-9a-f]{40}$/;
const MARK = /^AidenHQ-Merge: [0-9a-f-]{36}$/;
const repoArg = z.string().min(3).max(201).describe("owner/repo");
const number = z.number().int().min(1).max(9_999_999_999);
// A branch name GitHub takes: no spaces, no `..`, no leading `-` or `/`.
const branchArg = z.string().min(1).max(255).regex(/^(?!-|\/)(?!.*\.\.)[^\s~^:?*[\\]+$/, "a branch name");

const Ok = z.object({ ok: z.literal(true) });
const Verdict = z.union([z.object({ none: z.literal(true) }), z.object({ verdict: z.literal("pass") }), z.object({ verdict: z.literal("wait"), reasons: z.array(z.object({ text: z.string() })) })]);

/** Code review's verdict on the head, through the kernel; an answer out of shape refuses rather than passes. */
async function reviewOf(ctx: HostApi, repo: string, number: number, head: string): Promise<Review> {
  const v = Verdict.safeParse(await ctx.host("codehost.review_gate", { repo, number, head }));
  if (!v.success) throw new Refused(`code review's verdict on ${repo}#${number} could not be read: nothing was merged`);
  if ("none" in v.data) return "none";
  return v.data.verdict === "pass" ? { verdict: "pass" } : { verdict: "wait", reasons: v.data.reasons.map((r) => r.text) };
}
const HostRefusal = z.object({ kind: z.literal("refused"), why: z.string() });

/** The kernel's verdict on publishing `branch` of `repo` from the call's own task: refused with its words, or nothing. */
async function publishable(ctx: HostApi, repo: string, branch: string): Promise<void> {
  const r = await ctx.host("codehost.publish_check", { repo, branch });
  const no = HostRefusal.safeParse(r);
  if (no.success) throw new Refused(no.data.why);
  if (!Ok.safeParse(r).success) throw new Refused(`the publish check for ${repo} \`${branch}\` gave no answer: nothing was opened`);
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
  body: z.string().min(1).max(60_000),
  draft: z.boolean().optional(),
});
const updateInput = z.object({
  repo: repoArg,
  number,
  title: z.string().min(1).max(256).optional(),
  body: z.string().min(1).max(60_000).optional().describe("The PR's whole new description: it replaces the old one"),
  base: branchArg.optional(),
});
const mergeInput = z.object({
  repo: repoArg,
  number,
  head: z.string().regex(SHA).describe("The head commit the merge is for (40 hex): it merges only while the PR is still at it"),
  method: z.enum(["squash", "merge", "rebase"]).optional().describe("Set by the code host from what the repository allows"),
  mark: z.string().regex(MARK).optional().describe("Set by the code host"),
});
const closeInput = z.object({ repo: repoArg, number });
const branchInput = z.object({ repo: repoArg, branch: branchArg });
const runnerInput = z.object({
  org: z.string().regex(new RegExp(`^${NAME}$`)).describe("The GitHub organization the runner registers in"),
  runner_group: z.string().min(1).max(100).optional().describe("The org's runner group the runner joins (applied by the host, not sent to GitHub)"),
});

export const codehostReads: Record<string, Read> = {
  pr_state: read(
    "A pull request as the merge rule sees it: open, merged or closed, head commit and branch, draft, from a fork or not, labels, GitHub's merge state, its checks by name (newest run each), and `merge`: what pr_merge would do at its head now (merge, or wait/fail/done with why).",
    z.object({ repo: repoArg, number }),
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const state = MergeState.parse(await gh.graphql("merge_state", { owner, name, number: a.number }));
      const pr = state.repository?.pullRequest;
      if (!pr) throw new Refused(`${owner}/${name}#${a.number} not found`);
      const review = pr.state === "OPEN" ? await reviewOf(ctx, `${owner}/${name}`, a.number, pr.headRefOid) : "none";
      return {
        untrusted: UNTRUSTED,
        state: pr.state,
        head: pr.headRefOid,
        head_ref: pr.headRefName ?? null,
        base_ref: pr.baseRefName,
        draft: pr.isDraft ?? false,
        fork: pr.isCrossRepository ?? false,
        labels: (pr.labels?.nodes ?? []).map((l) => l.name),
        merge_state: pr.mergeStateStatus ?? null,
        checks: checksOf(pr),
        merge: decide(state, pr.headRefOid, Date.now(), review),
      };
    },
  ),
};

export const codehostWrites: Record<string, Write> = {
  pr_open: write(
    "Open a pull request, signed by you, from a branch of the same repository (agent/<task number>/<topic>, already pushed with code.push) into its default branch, or `base`. Returns GitHub's PR (number, html_url). Opening it records this task as the PR's owner, so later pushes onto the branch land.",
    openInput,
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      await checkText(ctx, `${owner}/${name}`, a);
      return { requests: [request("POST", `/repos/${owner}/${name}/pulls`, { title: a.title, head: a.head, base: a.base, body: a.body, ...(a.draft === undefined ? {} : { draft: a.draft }) })] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      await publishable(ctx, repo, a.head);
      const task = ctx.call.ref?.task;
      if (!task) throw new Refused("a pull request is a task's work");
      const base = a.base ?? (await defaultBranch(gh, owner, name));
      if (base === a.head) throw new Refused(`\`${a.head}\` is the PR's own base: publish a branch and open the PR from it`);
      // The task owns the branch's PR only if it opens the first: an open one is someone's to verify, never this task's.
      const open = await gh.get<{ number: number }[]>(`/repos/${owner}/${name}/pulls`, { head: `${owner}:${a.head}`, state: "open", per_page: 1 });
      if (open[0]) throw new Refused(`#${open[0].number} is already open from \`${a.head}\`: push to it, or open from a new branch`);
      await ctx.db.query("insert into pr_tasks (repo, branch, task_id) values ($1, $2, $3) on conflict (repo, branch) do update set task_id = excluded.task_id, opened_at = now()", [repo.toLowerCase(), a.head, task]);
      return { ...(await cleanText(ctx, repo, a)), repo, base };
    },
  ),
  pr_update: write(
    "Change a pull request's title, description (signed by you) or base branch.",
    updateInput,
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      if (a.title === undefined && a.body === undefined && a.base === undefined) throw new Refused("give a title, body or base to change");
      await checkText(ctx, `${owner}/${name}`, a);
      return { requests: [request("PATCH", `/repos/${owner}/${name}/pulls/${a.number}`, { ...(a.title === undefined ? {} : { title: a.title }), ...(a.body === undefined ? {} : { body: a.body }), ...(a.base === undefined ? {} : { base: a.base }) })] };
    },
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      return { ...(await cleanText(ctx, repo, a)), repo };
    },
  ),
  pr_merge: write(
    "Merge a pull request at the head you name, once it is ready: open on the default branch, still at that head, every check on the head green, code review's verdict passing it, and GitHub able to merge it. If it isn't ready the call is refused with why (`wait: …` comes right by itself, so ask again later; `fail: …` needs a fix). Nothing here updates, rebases or re-runs a PR.",
    mergeInput,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.method || !a.mark) throw new Refused("the merge was not checked: ask for it again");
      return { requests: [request("PUT", `/repos/${owner}/${name}/pulls/${a.number}/merge`, { sha: a.head, merge_method: a.method, commit_message: a.mark })] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const state = MergeState.parse(await gh.graphql("merge_state", { owner, name, number: a.number }));
      // GitHub's side first: a PR that can't merge anyway says why without asking code review.
      const pre = decide(state, a.head, Date.now(), "none");
      const d = pre.do === "merge" ? decide(state, a.head, Date.now(), await reviewOf(ctx, `${owner}/${name}`, a.number, a.head)) : pre;
      if (d.do !== "merge") throw new Refused(`${d.do === "done" ? "done" : d.do}: ${owner}/${name}#${a.number} ${d.why}`);
      // Fresh for every merge asked: the mark is how a lost answer is proved this write's, never another merge's.
      return { ...a, repo: `${owner}/${name}`, method: d.method, mark: `AidenHQ-Merge: ${randomUUID()}` };
    },
  ),
  pr_close: write("Close a pull request without merging it. Its branch stays.", closeInput, async (a) => {
    const { owner, name } = splitRepo(a.repo);
    return { requests: [request("PATCH", `/repos/${owner}/${name}/pulls/${a.number}`, { state: "closed" })] };
  }),
  branch_delete: write(
    "Delete a branch of a repository, never its default branch. Do it once its PR merged or closed.",
    branchInput,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      // Each part of the name as path data: a `#` or `?` in a branch name is never a fragment or a query.
      return { requests: [{ method: "DELETE", path: `/repos/${owner}/${name}/git/refs/heads/${a.branch.split("/").map(encodeURIComponent).join("/")}` }] };
    },
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      if ((await defaultBranch(gh, owner, name)) === a.branch) throw new Refused(`\`${a.branch}\` is ${owner}/${name}'s default branch: it is never deleted`);
      return { ...a, repo: `${owner}/${name}` };
    },
  ),
  runner_registration_token: write(
    "A one-hour registration token for a self-hosted Actions runner in an organization. The host uses it; it carries no message.",
    runnerInput,
    async (a) => ({ requests: [request("POST", `/orgs/${a.org}/actions/runners/registration-token`)] }),
  ),
};

const PullState = z.looseObject({ state: z.string(), merged: z.boolean(), merge_commit_sha: z.string().nullish(), head: z.looseObject({ sha: z.string() }) });
const Commit = z.looseObject({ sha: z.string(), commit: z.looseObject({ message: z.string() }) });
export type Proof = { state: "delivered"; result: unknown } | { state: "failed" | "unknown" };

/**
 * What a write whose answer was lost did (`hook:status`). Only a merge can tell: the PR merged with this write's own mark
 * in its merge commit is delivered; the PR still open, or closed unmerged, never took it (a synchronous merge has ended
 * by the time anything asks); merged by anyone else, or a commit that can't be read, is unknown.
 */
export async function proveWrite(tool: string, args: unknown, c: Ctx): Promise<Proof> {
  if (tool !== "pr_merge") return { state: "unknown" };
  const a = mergeInput.safeParse(args);
  if (!a.success || !a.data.mark) return { state: "unknown" };
  const { owner, name } = splitRepo(a.data.repo);
  const pr = PullState.parse(await c.gh.get(`/repos/${owner}/${name}/pulls/${a.data.number}`));
  if (!pr.merged) return { state: "failed" };
  if (!pr.merge_commit_sha) return { state: "unknown" };
  let commit: z.infer<typeof Commit>;
  try {
    commit = Commit.parse(await c.gh.get(`/repos/${owner}/${name}/commits/${pr.merge_commit_sha}`));
  } catch (e) {
    if (e instanceof HttpError) return { state: "unknown" };
    throw e;
  }
  const ours = commit.commit.message.split("\n").some((line) => line.trim() === a.data.mark);
  return ours ? { state: "delivered", result: { merged: true, sha: commit.sha } } : { state: "unknown" };
}

/** `codehost:facts`: a branch this task opened its PR from is the task's to push onto. Anything else is the kernel's floor. */
export async function publishFacts(input: unknown, ctx: HostApi): Promise<{ adopted?: true }> {
  const q = z.object({ repo: z.string(), branch: z.string(), task: z.string() }).parse(input);
  const { rows } = await ctx.db.query("select 1 from pr_tasks where repo = $1 and branch = $2 and task_id::text = $3", [q.repo.toLowerCase(), q.branch, q.task]);
  return rows.length ? { adopted: true } : {};
}
