import { createHash } from "node:crypto";
import { z, type HostApi } from "@aidenhq/core-sdk";
import { HttpError, Refused, request, splitRepo, UNTRUSTED, type GitHub } from "./client.ts";
import { checksOf, decide, MergeState, UNCHECKED, type Review } from "./merge-rule.ts";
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
  // No code review module answers (turned off, or failed to load): no verdict, so nothing merges.
  if ("none" in v.data) return { verdict: "wait", reasons: ["no code review module is on to give its verdict, and merging needs one"] };
  return v.data.verdict === "pass" ? { verdict: "pass" } : { verdict: "wait", reasons: v.data.reasons.map((r) => r.text) };
}
const HostRefusal = z.object({ kind: z.literal("refused"), why: z.string() });

/** The kernel's verdict on the call's own task changing `repo` (opening a PR from `branch`, when given): refused with its words, or nothing. */
async function publishable(ctx: HostApi, repo: string, branch?: string): Promise<void> {
  const r = await ctx.host("codehost.publish_check", { repo, ...(branch === undefined ? {} : { branch }) });
  const no = HostRefusal.safeParse(r);
  if (no.success) throw new Refused(no.data.why);
  if (!Ok.safeParse(r).success) throw new Refused(`the publish check for ${repo} gave no answer: nothing was sent`);
}

/** One mark per task and PR head: a replayed step gets the same arguments back, and no other actor's merge carries it. */
function markOf(task: string, repo: string, number: number, head: string): string {
  const h = createHash("sha256").update(`${task}:${repo.toLowerCase()}#${number}@${head}`).digest("hex");
  return `AidenHQ-Merge: ${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// An open's mark: plain hex, which the product repo's scrub passes (a uuid shape is owner data there).
function openMark(task: string, repo: string, a: { head: string; base: string; title: string }): string {
  return `AidenHQ-Open: ${createHash("sha256").update(JSON.stringify([task, repo.toLowerCase(), a.head, a.base, a.title])).digest("hex").slice(0, 32)}`;
}
const OPEN_MARK = /<!-- (AidenHQ-Open: [0-9a-f]{32}) -->/g;

const PrFile = z.array(z.looseObject({ filename: z.string(), status: z.string() }));
// GitHub lists at most 3,000 of a PR's files over REST; a longer list stays cut, which the merge rule reads as unscanned.
const FILE_PAGES = 30;
/** The merge state, its file list paged in full when GraphQL's first 100 were cut (a skipped image scan reads it). */
async function mergeStateOf(gh: GitHub, owner: string, name: string, number: number): Promise<MergeState> {
  const state = MergeState.parse(await gh.graphql("merge_state", { owner, name, number }));
  const pr = state.repository?.pullRequest;
  if (!pr?.files?.pageInfo.hasNextPage) return state;
  const nodes: { path: string; changeType: string }[] = [];
  let page = 1;
  for (; page <= FILE_PAGES; page++) {
    const got = PrFile.parse(await gh.get(`/repos/${owner}/${name}/pulls/${number}/files`, { per_page: 100, page }));
    nodes.push(...got.map((f) => ({ path: f.filename, changeType: f.status === "removed" ? "DELETED" : f.status.toUpperCase() })));
    if (got.length < 100) break;
  }
  pr.files = { pageInfo: { hasNextPage: page > FILE_PAGES }, nodes };
  return state;
}

const BranchRef = z.looseObject({
  repository: z.looseObject({
    ref: z.looseObject({ target: z.looseObject({ oid: z.string() }), associatedPullRequests: z.looseObject({ nodes: z.array(z.looseObject({ number: z.number(), url: z.string(), body: z.string(), baseRepository: z.looseObject({ nameWithOwner: z.string() }) })) }) }).nullable(),
  }).nullable(),
});
/** A branch's tip and its first open PR into any repository of the fork network; undefined when the branch doesn't exist. */
async function branchRef(gh: GitHub, owner: string, name: string, branch: string) {
  const d = BranchRef.parse(await gh.graphql("branch_prs", { owner, name, ref: `refs/heads/${branch}` }));
  if (!d.repository) throw new Refused(`${owner}/${name} not found`);
  return d.repository.ref ?? undefined;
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
  // Under GitHub's 65,536 with room for the open's mark and the signature, which the plan's parse counts.
  body: z.string().min(1).max(65_000),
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
  ask: z.string().min(1).max(100).optional().describe("A module's own name for this ask (its event position): its merge's mark is its own"),
});
const closeInput = z.object({ repo: repoArg, number });
const branchInput = z.object({ repo: repoArg, branch: branchArg, tip: z.string().regex(SHA).optional().describe("Set by the code host") });

export const codehostReads: Record<string, Read> = {
  pr_state: read(
    "A pull request as the merge rule sees it: open, merged or closed, head commit and branch, draft, from a fork or not, labels, the task that opened it (`task`, null for a PR no task opened), GitHub's merge state, its checks by name (newest run each), and `merge`: what pr_merge would do at its head now (merge, or wait/fail/done with why).",
    z.object({ repo: repoArg, number }),
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const state = await mergeStateOf(gh, owner, name, a.number);
      const pr = state.repository?.pullRequest;
      if (!pr) throw new Refused(`${owner}/${name}#${a.number} not found`);
      const review = pr.state === "OPEN" ? await reviewOf(ctx, `${owner}/${name}`, a.number, pr.headRefOid) : "unchecked";
      // The task that opened it (the code host's own record, written only once GitHub confirmed the open): null for any other PR.
      const opened = (await ctx.db.query("select task_id::text as task from pr_tasks where repo = $1 and number = $2", [`${owner}/${name}`.toLowerCase(), a.number])).rows[0];
      return {
        untrusted: UNTRUSTED,
        task: typeof opened?.task === "string" ? opened.task : null,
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
    "Open a pull request, signed by you, from a branch of the same repository (agent/<task number>/<topic>, already pushed with code.push) into its default branch, or `base`. Returns GitHub's PR (number, html_url). Once GitHub confirms it, this task is the PR's owner, so later pushes onto the branch land.",
    openInput,
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      await checkText(ctx, `${owner}/${name}`, a);
      return { requests: [request("POST", `/repos/${owner}/${name}/pulls`, { title: a.title, head: a.head, base: a.base, body: a.body, ...(a.draft === undefined ? {} : { draft: a.draft }) })] };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      // Right before sending, only what can change while it waited: the repo's scope (the branch, base and signed text
      // were settled at intent, and the sender may be a chat's self-task, not the task whose namespace it is).
      await publishable(ctx, repo, recheck ? undefined : a.head);
      const base = a.base ?? (await defaultBranch(gh, owner, name));
      if (base === a.head) throw new Refused(`\`${a.head}\` is the PR's own base: publish a branch and open the PR from it`);
      // The task owns the branch's PR only if it opens the first: an open one, into any repository of the fork network,
      // is someone's to verify, never this task's.
      const open = (await branchRef(gh, owner, name, a.head))?.associatedPullRequests.nodes[0];
      if (open) throw new Refused(`#${open.number} (${open.baseRepository.nameWithOwner}) is already open from \`${a.head}\`: push to it, or open from a new branch`);
      if (recheck) return a;
      // The open's own mark, in a comment GitHub doesn't render: how a lost answer is proved this write's PR.
      const clean = await cleanText(ctx, repo, a);
      return { ...clean, body: `${clean.body}\n\n<!-- ${openMark(ctx.call.ref?.task ?? "module", repo, { head: a.head, base, title: clean.title })} -->`, repo, base };
    },
  ),
  pr_update: write(
    "Change the title, description (signed by you) or base branch of a pull request this task opened.",
    updateInput,
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      if (a.title === undefined && a.body === undefined && a.base === undefined) throw new Refused("give a title, body or base to change");
      await checkText(ctx, `${owner}/${name}`, a);
      return { requests: [request("PATCH", `/repos/${owner}/${name}/pulls/${a.number}`, { ...(a.title === undefined ? {} : { title: a.title }), ...(a.body === undefined ? {} : { body: a.body }), ...(a.base === undefined ? {} : { base: a.base }) })] };
    },
    async (a, { ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      await publishable(ctx, repo);
      // Right before sending only the scope is asked again: ownership and text were settled at intent.
      if (recheck) return a;
      // A task changes only a PR it opened (recorded when GitHub confirmed it), never someone else's.
      const task = ctx.call.ref?.task;
      if (task) {
        const { rows } = await ctx.db.query("select 1 from pr_tasks where repo = $1 and number = $2 and task_id::text = $3", [repo.toLowerCase(), a.number, task]);
        if (!rows.length) throw new Refused(`${repo}#${a.number} isn't a pull request this task opened: comment on it instead`);
      }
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
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      const state = await mergeStateOf(gh, owner, name, a.number);
      // GitHub's side first: a PR that can't merge anyway says why without asking code review.
      const pre = decide(state, a.head, Date.now(), "unchecked");
      const d = pre.do === "wait" && pre.why === UNCHECKED ? decide(state, a.head, Date.now(), await reviewOf(ctx, `${owner}/${name}`, a.number, a.head)) : pre;
      if (d.do !== "merge") throw new Refused(`${d.do === "done" ? "done" : d.do}: ${owner}/${name}#${a.number} ${d.why}`);
      // The mark is how a lost answer is proved this task's merge, never another actor's. The recheck before sending keeps
      // the decided mark, whoever sends it (a chat's self-task resuming the owner's decision).
      // A module's own merge has no task: its `ask` makes each write's mark its own (a retry at the same head is another
      // write, never proved by this one's merge) and the same on a replay of that write.
      if (!ctx.call.ref?.task && !a.ask) throw new Refused("a module's own merge names its ask (its event position), so its mark is its own");
      const mark = recheck && a.mark ? a.mark : markOf(ctx.call.ref?.task ?? `module:${a.ask}`, `${owner}/${name}`, a.number, a.head);
      return { ...a, repo: `${owner}/${name}`, method: d.method, mark };
    },
  ),
  pr_close: write(
    "Close a pull request without merging it. Its branch stays.",
    closeInput,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("PATCH", `/repos/${owner}/${name}/pulls/${a.number}`, { state: "closed" })] };
    },
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      return { ...a, repo: `${owner}/${name}` };
    },
  ),
  branch_delete: write(
    "Delete a branch of a repository, never its default branch. Do it once its PR merged or closed.",
    branchInput,
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      // Each part of the name as path data: a `#` or `?` in a branch name is never a fragment or a query.
      return { requests: [{ method: "DELETE", path: `/repos/${owner}/${name}/git/refs/heads/${a.branch.split("/").map(encodeURIComponent).join("/")}` }] };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      if ((await defaultBranch(gh, owner, name)) === a.branch) throw new Refused(`\`${a.branch}\` is ${owner}/${name}'s default branch: it is never deleted`);
      // Bound to the tip it was decided on: a branch that moved while it waited (new work on it) is not deleted.
      const tip = (await branchRef(gh, owner, name, a.branch))?.target.oid;
      if (!tip) throw new Refused(`${owner}/${name} has no branch \`${a.branch}\``);
      if (recheck && tip !== a.tip) throw new Refused(`\`${a.branch}\` moved to \`${tip.slice(0, 12)}\` since its deletion was decided: ask again`);
      return { ...a, repo: `${owner}/${name}`, tip };
    },
  ),
};

const PullState = z.looseObject({ state: z.string(), merged: z.boolean(), merge_commit_sha: z.string().nullish(), head: z.looseObject({ sha: z.string() }) });
const Commit = z.looseObject({ sha: z.string(), commit: z.looseObject({ message: z.string() }) });
export type Proof = { state: "delivered"; result: unknown } | { state: "failed" | "unknown" };

/**
 * What a write whose answer was lost did (`hook:status`).
 * - An open: the PR open from its branch into its repository whose body carries this write's own mark.
 * - A merge: the PR merged at its head with this write's own mark in its merge commit.
 * Anything else (not there yet, merged by anyone else, a commit that can't be read) is unknown.
 */
export async function proveWrite(tool: string, args: unknown, c: Ctx): Promise<Proof> {
  if (tool === "pr_open") {
    const a = Opened.safeParse(args);
    // The mark appended last is this write's, whatever an earlier description copied in carries.
    const mark = [...(a.data?.body.matchAll(OPEN_MARK) ?? [])].at(-1)?.[1];
    if (!a.success || !mark) return { state: "unknown" };
    const { owner, name } = splitRepo(a.data.repo);
    const pr = (await branchRef(c.gh, owner, name, a.data.head))?.associatedPullRequests.nodes[0];
    const ours = pr && pr.baseRepository.nameWithOwner.toLowerCase() === `${owner}/${name}`.toLowerCase() && pr.body.includes(mark);
    return ours ? { state: "delivered", result: { number: pr.number, html_url: pr.url } } : { state: "unknown" };
  }
  if (tool !== "pr_merge") return { state: "unknown" };
  const a = mergeInput.safeParse(args);
  if (!a.success || !a.data.mark) return { state: "unknown" };
  const { owner, name } = splitRepo(a.data.repo);
  const pr = PullState.parse(await c.gh.get(`/repos/${owner}/${name}/pulls/${a.data.number}`));
  // Unmerged proves nothing: the merge may still be landing.
  if (!pr.merged || !pr.merge_commit_sha || pr.head.sha !== a.data.head) return { state: "unknown" };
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

const Opened = z.object({ repo: z.string(), head: z.string(), body: z.string() });
const Created = z.looseObject({ number: z.number().int().positive() });

/** `hook:delivered`: a PR GitHub confirmed opening is recorded with its number and the task that opened it (the write's own,
 *  never the attempt that happened to send it, such as a chat's self-task resuming an owner's decision). */
export async function recordDelivered(tool: string, args: unknown, result: unknown, task: string | null, ctx: HostApi): Promise<void> {
  if (tool !== "pr_open") return;
  const a = Opened.safeParse(args);
  const pr = Created.safeParse(result);
  if (!a.success || !pr.success || !task) return;
  await ctx.db.query("insert into pr_tasks (repo, number, branch, task_id) values ($1, $2, $3, $4) on conflict (repo, number) do nothing", [a.data.repo.toLowerCase(), pr.data.number, a.data.head, task]);
}

/**
 * `codehost:facts`: a branch is this task's to push onto only while every open PR on it (`open`, as the kernel read them,
 * each with the repository it targets) is one this task opened in this repository. Anything else is the kernel's floor.
 */
export async function publishFacts(input: unknown, ctx: HostApi): Promise<{ adopted?: true }> {
  const q = z.object({ repo: z.string(), branch: z.string(), task: z.string(), open: z.array(z.object({ number: z.number().int(), repo: z.string() })) }).parse(input);
  if (!q.open.length || q.open.some((p) => p.repo.toLowerCase() !== q.repo.toLowerCase())) return {};
  const numbers = q.open.map((p) => p.number);
  const { rows } = await ctx.db.query("select number from pr_tasks where repo = $1 and branch = $2 and task_id::text = $3 and number = any($4::int[])", [q.repo.toLowerCase(), q.branch, q.task, numbers]);
  return rows.length === numbers.length ? { adopted: true } : {};
}
