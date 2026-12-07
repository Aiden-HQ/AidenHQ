import { noInstanceDetails, withoutInstanceDetails, z } from "@aidenhq/core-sdk";
import { Refused, request, splitRepo, type GitHub } from "./client.ts";
import { publishable } from "./codehost.ts";
import { publicTerms, signedClean } from "./product.ts";
import { publicText } from "./scrub.ts";
import { read, write, type Read, type Write } from "./tool.ts";

// A PR's upkeep writes, made by a module's own code (Ship) as well as by agents. The destructive ones are gated
// (`tools.gated`): each is bound to the head it was decided at and checked again right before sending, so a module that lists
// it under its own `calls` makes it with no agent and no review. The note and the assignment are reversible.

const SHA = /^[0-9a-f]{40}$/;
const repoArg = z.string().min(3).max(201).describe("owner/repo");
const number = z.number().int().min(1).max(9_999_999_999);
const head = z.string().regex(SHA).describe("The head commit it is for (40 hex): nothing is sent once the PR has moved past it");
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
// A note's marker: one hidden line, so the same note is found and edited in place.
const MARKER = /^aidenhq-[a-z][a-z-]{0,40}$/;

const Pull = z.looseObject({
  state: z.string(),
  user: z.looseObject({ login: z.string() }).nullish(),
  maintainer_can_modify: z.boolean().optional(),
  head: z.looseObject({ sha: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
});
/** The PR, open and still at `at`: else refused, so a write decided on one head never lands on another. */
async function openAt(gh: GitHub, owner: string, name: string, n: number, at: string): Promise<z.infer<typeof Pull>> {
  const pr = Pull.parse(await gh.get(`/repos/${owner}/${name}/pulls/${n}`));
  if (pr.state !== "open") throw new Refused(`${owner}/${name}#${n} is ${pr.state}: nothing was sent`);
  if (pr.head.sha !== at) throw new Refused(`${owner}/${name}#${n} moved to \`${pr.head.sha.slice(0, 12)}\` since \`${at.slice(0, 12)}\`: nothing was sent`);
  return pr;
}

const Run = z.looseObject({ id: z.number(), workflow_id: z.number(), status: z.string(), conclusion: z.string().nullish(), created_at: z.string(), head_sha: z.string(), path: z.string().optional() });
// A run that ended red, including one whose jobs never started (startup_failure); a cancelled run is superseded, not red.
const RED = new Set(["failure", "timed_out", "startup_failure"]);
/** The newest run of each workflow at the head that ended red. */
async function redRuns(gh: GitHub, owner: string, name: string, at: string): Promise<number[]> {
  const all = z.object({ workflow_runs: z.array(Run) }).parse(await gh.get(`/repos/${owner}/${name}/actions/runs`, { head_sha: at, per_page: 100 })).workflow_runs;
  const latest = new Map<number, z.infer<typeof Run>>();
  for (const r of all) if (r.head_sha === at && (latest.get(r.workflow_id)?.created_at ?? "") < r.created_at) latest.set(r.workflow_id, r);
  return [...latest.values()].filter((r) => r.status === "completed" && RED.has(r.conclusion ?? "")).map((r) => r.id).sort((a, b) => a - b);
}

const WORKFLOW = /^[\w.-]{1,100}\.ya?ml$/;
export const upkeepReads: Record<string, Read> = {
  workflow_run: read(
    "The newest run at a commit of one workflow (its file name in .github/workflows): its status and conclusion, or `run: null` when it has none yet.",
    z.object({ repo: repoArg, head, workflow: z.string().regex(WORKFLOW) }),
    async (a, { gh }) => {
      const { owner, name } = splitRepo(a.repo);
      const all = z.object({ workflow_runs: z.array(Run) }).parse(await gh.get(`/repos/${owner}/${name}/actions/runs`, { head_sha: a.head, per_page: 100 })).workflow_runs;
      const mine = all.filter((r) => r.head_sha === a.head && (r.path ?? "").split("@")[0] === `.github/workflows/${a.workflow}`).sort((x, y) => (x.created_at < y.created_at ? 1 : -1))[0];
      return { run: mine ? { id: mine.id, status: mine.status, conclusion: mine.conclusion ?? null, created_at: mine.created_at } : null };
    },
  ),
};

const CommentRow = z.looseObject({ id: z.number(), body: z.string().nullish(), user: z.looseObject({ login: z.string() }).nullish() });
const NOTE_PAGES = 10;
/** This connection's own comment on the PR that carries the note's marker, if any. */
async function ownNote(gh: GitHub, owner: string, name: string, n: number, marker: string): Promise<number | undefined> {
  const me = z.looseObject({ login: z.string() }).parse(await gh.get("/user")).login.toLowerCase();
  const mark = `<!-- ${marker} -->`;
  for (let page = 1; page <= NOTE_PAGES; page++) {
    const got = z.array(CommentRow).parse(await gh.get(`/repos/${owner}/${name}/issues/${n}/comments`, { per_page: 100, page }));
    const hit = got.find((c) => c.user?.login.toLowerCase() === me && (c.body ?? "").startsWith(mark));
    if (hit) return hit.id;
    if (got.length < 100) return undefined;
  }
  return undefined;
}

const deny = (why: string): never => {
  throw new Refused(why);
};

export const upkeepWrites: Record<string, Write> = {
  pr_update_branch: write(
    "Bring a pull request's base branch into it (GitHub's update branch: a merge commit, never a rebase), only while it is still open at the head you name.",
    z.object({ repo: repoArg, number, head }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("PUT", `/repos/${owner}/${name}/pulls/${a.number}/update-branch`, { expected_head_sha: a.head })] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      // The install's publish scope, as for every write that changes a branch.
      await publishable(ctx, `${owner}/${name}`);
      const pr = await openAt(gh, owner, name, a.number, a.head);
      // A fork's branch is its author's: updated only where they let maintainers push.
      const same = (pr.head.repo?.full_name ?? "").toLowerCase() === `${owner}/${name}`.toLowerCase();
      if (!same && pr.maintainer_can_modify !== true) throw new Refused(`${owner}/${name}#${a.number} is from a fork whose author doesn't let maintainers push: nothing was sent`);
      return { ...a, repo: `${owner}/${name}` };
    },
  ),
  pr_rerun: write(
    "Re-run the failed jobs of a pull request's red GitHub Actions runs at the head you name (the newest run of each workflow; a run whose jobs never started too), only while the PR is still at that head and those runs are still red.",
    z.object({ repo: repoArg, number, head, runs: z.array(z.number().int().positive()).min(1).max(20).optional().describe("Set by the code host") }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      if (!a.runs?.length) throw new Refused("the re-run was not checked: ask for it again");
      return { requests: a.runs.map((id) => request("POST", `/repos/${owner}/${name}/actions/runs/${id}/rerun-failed-jobs`)) };
    },
    async (a, { gh, ctx }, recheck) => {
      const { owner, name } = splitRepo(a.repo);
      await publishable(ctx, `${owner}/${name}`);
      await openAt(gh, owner, name, a.number, a.head);
      const red = await redRuns(gh, owner, name, a.head);
      // Right before sending, exactly the runs decided on must still be the red ones: one GitHub re-ran since is not re-run twice.
      if (recheck && (red.length !== (a.runs ?? []).length || red.some((id, i) => id !== a.runs?.[i]))) throw new Refused(`${owner}/${name}#${a.number}'s red runs changed since the re-run was decided: nothing was sent`);
      if (!red.length) throw new Refused(`${owner}/${name}#${a.number} has no red Actions run at \`${a.head.slice(0, 12)}\` to re-run`);
      return { ...a, repo: `${owner}/${name}`, runs: red };
    },
  ),
  pr_note: write(
    "Post or edit in place one note of yours on a pull request, signed by you: the note is found by its `marker` (one per PR and marker), so a later call replaces its text instead of adding a comment.",
    z.object({ repo: repoArg, number, marker: z.string().regex(MARKER), body: z.string().min(1).max(20_000), comment: z.number().int().positive().optional().describe("Set by the code host") }),
    async (a, { ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      // The signed text as it will be sent: the product repo's public text holds no owner data, and no thread gets the instance's.
      const p = await publicTerms(ctx);
      if (p.repo === `${owner}/${name}`.toLowerCase()) signedClean(a.body, p.terms, "note");
      noInstanceDetails(a.body, "note", deny);
      const body = { body: a.body };
      return { requests: [a.comment ? request("PATCH", `/repos/${owner}/${name}/issues/comments/${a.comment}`, body) : request("POST", `/repos/${owner}/${name}/issues/${a.number}/comments`, body)] };
    },
    async (a, { gh, ctx }) => {
      const { owner, name } = splitRepo(a.repo);
      const repo = `${owner}/${name}`;
      const mark = `<!-- ${a.marker} -->`;
      const text = withoutInstanceDetails(a.body.startsWith(mark) ? a.body.slice(mark.length).trimStart() : a.body);
      const p = await publicTerms(ctx);
      const clean = p.repo === repo.toLowerCase() ? publicText(text, p.terms, "note") : text;
      // The comment to edit is read from GitHub every time, never taken from the caller.
      const comment = await ownNote(gh, owner, name, a.number, a.marker);
      return { repo, number: a.number, marker: a.marker, body: `${mark}\n${clean}`, ...(comment ? { comment } : {}) };
    },
  ),
  pr_assign: write(
    "Assign a person to a pull request (GitHub login), so it shows in their own list.",
    z.object({ repo: repoArg, number, login: z.string().regex(LOGIN) }),
    async (a) => {
      const { owner, name } = splitRepo(a.repo);
      return { requests: [request("POST", `/repos/${owner}/${name}/issues/${a.number}/assignees`, { assignees: [a.login] })] };
    },
  ),
};
