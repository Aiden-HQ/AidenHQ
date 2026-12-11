// The only place Ship names the code host's tools (the github module's code host):
//   facts    `github.pr_state({ repo, number, comments? })`: one PR's merge-relevant state at its current head, with the code
//            host's own merge verdict (`merge`: merge, wait (maybe with `retarget`), fail or done), code review's open
//            findings and tier, and with `comments` the members' review threads and comments nobody answered.
//   writes   Ship's own module calls: the gated, head-bound `pr_merge`, `pr_update_branch`, `pr_rerun`, `pr_close` and
//            `branch_delete` (each checked again right before sending), and the reversible `pr_retarget`, `pr_update`
//            (a title), `pr_note` (the status note) and `pr_assign`.
//   member   `github.repo_permission({ repo, login })`: whether a login holds write access, for a hand-off.
//   regen    `github.workflow_run({ repo, head, workflow })`: the newest run of the workflow that makes generated paths again.
import { readTool, z, type HostApi } from "@aidenhq/core-sdk";
import { isPassCut, PassCut, readWithin, roomIn, within } from "./deadline.ts";

export const AGENT = "ship";
const STATE = { connection: "github", tool: "pr_state" } as const;
const githubTool = <T extends string>(t: T) => ({ connection: "github", tool: t }) as const;
export const MERGE = githubTool("pr_merge");
/** The GitHub App's approving review, on the code host's App-only connection. */
export const APPROVE = { connection: "github_approve", tool: "pr_approve" } as const;
export const CLOSE = githubTool("pr_close");
export const RETARGET = githubTool("pr_retarget");
export const UPDATE_BRANCH = githubTool("pr_update_branch");
export const RERUN = githubTool("pr_rerun");
export const RETITLE = githubTool("pr_update");
export const NOTE = githubTool("pr_note");
export const ASSIGN = githubTool("pr_assign");
/** A review asked of the people best placed to give it (the code host picks them), where a person's approval is all that is left. */
export const REQUEST_REVIEW = githubTool("pr_request_review");
const PR_CHANGES = githubTool("pr_changes");

/** A PR's own change as a conflict merge must keep it: the files it adds and deletes, and its base's tip when read. */
export const IntentSchema = z.object({ base: z.string(), files: z.record(z.string(), z.enum(["added", "removed"])) });
type Intent = z.infer<typeof IntentSchema>;
const Changes = z.object({ base: z.string(), cut: z.boolean(), files: z.array(z.object({ path: z.string(), status: z.string() })), base_changed: z.array(z.string()).optional() });

export async function intentOf(ctx: HostApi, repo: string, number: number, cutoff?: number): Promise<Intent> {
  const c = Changes.parse(await read(ctx, cutoff, PR_CHANGES.connection, PR_CHANGES.tool, { repo, number }));
  return { base: c.base, files: Object.fromEntries(c.files.flatMap((f) => (f.status === "added" || f.status === "removed" ? [[f.path, f.status]] : []))) };
}

/** What a merge of the base undid of the PR's own change: a file it deletes brought back, or a file it adds dropped. A path the
 *  base itself changed since is the base's (it may have deleted or added the same file), so it never counts. */
export async function intentBroken(ctx: HostApi, repo: string, number: number, was: Intent, cutoff?: number): Promise<string[]> {
  const c = Changes.parse(await read(ctx, cutoff, PR_CHANGES.connection, PR_CHANGES.tool, { repo, number, since_base: was.base }));
  if (c.cut) return [];
  const now = new Map(c.files.map((f) => [f.path, f.status]));
  const theirs = new Set(c.base_changed ?? []);
  return Object.entries(was.files).flatMap(([path, status]) => {
    if (now.get(path) === status || theirs.has(path)) return [];
    return [status === "removed" ? `${path} (the PR deletes it; the merge brought it back)` : `${path} (the PR adds it; the merge dropped it)`];
  });
}
/** Whether the PR's head moved from `from` to `to` only by merging its base in (github's `pr_head_moved`): a fix at work goes on. */
export async function baseMergedOnly(ctx: HostApi, repo: string, number: number, from: string, to: string, cutoff?: number): Promise<boolean> {
  return z.object({ merges_only: z.boolean() }).parse(await read(ctx, cutoff, "github", "pr_head_moved", { repo, number, from, to })).merges_only;
}
/** Resolves a review thread by its root comment: reversible, carries no text. */
export const RESOLVE_THREAD = githubTool("pr_resolve_thread");
/** Code review's one-off review of a pull request link: the review Ship asks of a fork before touching it. */
export const FORK_REVIEW = { connection: "code_review", tool: "code_review_run" } as const;
/** The runs of a PR, to see that the fork's review began. */
const REVIEW_RUNS = { connection: "code_review", tool: "code_review_runs" } as const;
const approvalCarry = <T extends string>(t: T) => ({ connection: "approval_carry", tool: t }) as const;
/** The approval check's own tools (the approval-carry module, which Ship never requires): the one gated action, and the two reads. */
export const DISMISS = approvalCarry("approval_carry_dismiss");
const VERIFY = approvalCarry("approval_carry_verify");
const CARRY_STATUS = approvalCarry("approval_carry_status");
/** The required check approval-carry posts; its observe twin (`… (observe)`) is neutral and never read as a result. */
export const HOLDS = "aidenhq/approval-holds";
const SWEEP = githubTool("branch_sweep");
export const DELETE_BRANCH = githubTool("branch_delete");
const PERMISSION = githubTool("repo_permission");
const WORKFLOW_RUN = githubTool("workflow_run");

/** A code-host read inside a pass, or an ordinary one when the caller has no deadline (the event path reads none). */
const read = (ctx: HostApi, cutoff: number | undefined, connection: string, tool: string, args: unknown): Promise<unknown> =>
  cutoff === undefined ? readTool(ctx, connection, tool, args) : readWithin(ctx, cutoff, connection, tool, args);

const TIERS = ["skip", "trivial", "standard", "sensitive"] as const;
const State = z.object({
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  head: z.string().min(1),
  head_ref: z.string().nullish().transform((v) => v ?? ""),
  title: z.string().nullish().transform((v) => v ?? ""),
  author: z.string().nullish().transform((v) => v ?? ""),
  author_bot: z.boolean().default(false),
  draft: z.boolean().default(false),
  fork: z.boolean().default(false),
  head_repo: z.string().nullish().transform((v) => v ?? null),
  can_modify: z.boolean().default(false),
  labels: z.array(z.string()).default([]),
  merge_state: z.string().nullish().transform((v) => v ?? ""),
  review_requested: z.boolean().default(false),
  changes_requested: z.boolean().default(false),
  // The task that opened the PR (the code host's pr_tasks record), when an agent's task did: a fleet task PR.
  task: z.string().nullable().default(null),
  // Opened by the kernel for the owner's own app code (`code.publish_app`): no task, but the install's own PR as a task's is.
  published: z.boolean().default(false),
  // `required` false: the base branch does not require it, so it is informational (never a CI failure to fix or wait on).
  checks: z.array(z.object({ name: z.string(), status: z.string(), required: z.boolean().default(true) })).default([]),
  // `pr_state` pages its checks (a reply budget): the last check's key, for the next page.
  next_checks_from: z.string().optional(),
  // The rollup was still cut when `pr_state` answered: `checks` is a part of the list, never the whole.
  checks_cut: z.boolean().default(false),
  open_findings: z.number().int().min(0).nullish().transform((v) => v ?? 0),
  tier: z.enum(TIERS).nullish().transform((v) => v ?? null).catch(null),
  member_comments: z.number().int().min(0).default(0),
  // A person with write access approved (a writer's latest opinionated review), and the review threads still open.
  approved: z.boolean().default(false),
  stale_app_approval: z.boolean().default(false),
  app_approved_here: z.boolean().default(false),
  open_threads: z.array(z.object({ id: z.string(), comment: z.number().int(), path: z.string().default(""), author: z.string().default(""), can_resolve: z.boolean().default(true) })).default([]),
  merge: z.object({ do: z.enum(["merge", "wait", "fail", "done"]), why: z.string().optional(), retarget: z.string().optional(), via: z.string().optional(), approval: z.boolean().optional(), appApprove: z.boolean().optional(), settling: z.boolean().optional() }).loose(),
  base_ref: z.string().nullish().transform((v) => v ?? ""),
});

/** What Ship reads of a PR: the code host's state, reduced to the facts the rounds judge. */
export type Facts = {
  state: "open" | "closed" | "merged";
  head: string;
  headRef: string;
  title: string;
  author: string;
  /** The code host says an App or bot account opened it (the kind, not the login: a GraphQL bot login carries no `[bot]` suffix). */
  authorBot: boolean;
  draft: boolean;
  /** The head lives in another repository; `canModify`: its author lets maintainers push there. */
  fork: boolean;
  headRepo: string | null;
  canModify: boolean;
  labels: string[];
  /** The task that opened the PR: set for a fleet task PR, which Ship adopts when it opens. */
  task: string | null;
  /** The kernel opened it for the owner's own app code: Ship adopts it as it does a fleet task's. */
  published: boolean;
  /** The code host's verdict at the head is `merge`: checks, review and receipts all pass. */
  ready: boolean;
  /** The code host's verdict when it is not `merge`: `fail` needs something done before it can merge (no wait clears it), `wait` clears by itself; `why` in its words. */
  verdict: { do: "merge" | "wait" | "fail" | "done"; why: string };
  /** Everything Ship judges passes and GitHub has not yet said it can merge (its merge state is stale or not worked out): read again soon. */
  settling: boolean;
  /** The branch the PR merges into: a change (a retarget, by anyone) brings it in before the PR merges, so CI runs against it. */
  base: string;
  /** Everything else passes, and the branch rules need an approving review on the head. */
  needsApproval: boolean;
  /** The App's approval may be sent for that review: GitHub has confirmed it is the rule (a code-owner request on an UNKNOWN read has not). */
  appMayApprove: boolean;
  /** The App made an approval on an earlier commit that may still stand: it is dismissed before anything merges. */
  staleApproval: boolean;
  /** The App's approval stands on this head, so a rule still asking for a review asks for another reviewer's. */
  appApproved: boolean;
  /** Its merge, when the verdict is `merge`, goes through the branch's merge queue. */
  viaQueue: boolean;
  /** The stacked PR's parent merged: move it onto this branch. */
  retarget: string | null;
  /** GitHub cannot merge it as it stands: a conflict with the base. */
  dirty: boolean;
  /** GitHub says the branch must take its base first (a branch that requires up-to-date PRs). */
  behind: boolean;
  /** A review is asked of someone, and a reviewer's latest verdict asks for changes. */
  reviewRequested: boolean;
  changesRequested: boolean;
  /** `complete: false`: the code host could not read every check page, so the state judges only part of the list. */
  checks: { state: "green" | "red" | "pending"; failing: string[]; complete: boolean };
  tier: (typeof TIERS)[number] | null;
  open_findings: number;
  member_comments: number;
  /** A person with write access approved: no optional update is made after it (each push cancels an approval a repo may count). */
  approved: boolean;
  /** The review threads still open, each by the root comment `pr_resolve_thread` names. */
  threads: { id: string; comment: number; path: string; author: string; canResolve: boolean }[];
  /** The required approval check at the head: passing, failing, still running, or not posted (approval-carry is off here). */
  holds: "pass" | "fail" | "pending" | "absent";
};

const FAILED = new Set(["failure", "error", "cancelled", "timed_out", "action_required", "startup_failure"]);
const DONE = new Set(["success", "neutral", "skipped"]);

function factsOf(s: z.infer<typeof State>): Facts {
  // The approval check is not CI work: it is judged apart (`holds`), so a red one is never a re-run or a CI fix.
  const own = s.checks.filter((c) => c.name !== HOLDS && c.required);
  const holds = s.checks.find((c) => c.name === HOLDS);
  const failing = own.filter((c) => FAILED.has(c.status.toLowerCase())).map((c) => c.name);
  const pending = own.some((c) => !FAILED.has(c.status.toLowerCase()) && !DONE.has(c.status.toLowerCase()));
  return {
    state: s.state === "OPEN" ? "open" : s.state === "MERGED" ? "merged" : "closed",
    head: s.head,
    headRef: s.head_ref,
    title: s.title,
    author: s.author,
    authorBot: s.author_bot,
    draft: s.draft,
    fork: s.fork,
    headRepo: s.head_repo,
    canModify: s.can_modify,
    labels: s.labels,
    task: s.task,
    published: s.published,
    ready: s.merge.do === "merge",
    verdict: { do: s.merge.do, why: s.merge.why ?? "" },
    staleApproval: s.stale_app_approval,
    appApproved: s.app_approved_here,
    needsApproval: s.merge.do === "wait" && s.merge.approval === true,
    appMayApprove: s.merge.do === "wait" && s.merge.approval === true && s.merge.appApprove !== false,
    settling: s.merge.do === "wait" && s.merge.settling === true,
    base: s.base_ref,
    viaQueue: s.merge.do === "merge" && s.merge.via === "queue",
    retarget: s.merge.do === "wait" && s.merge.retarget ? s.merge.retarget : null,
    dirty: s.merge_state.toUpperCase() === "DIRTY",
    behind: s.merge_state.toUpperCase() === "BEHIND",
    reviewRequested: s.review_requested,
    changesRequested: s.changes_requested,
    checks: { state: failing.length ? "red" : pending ? "pending" : "green", failing, complete: !s.checks_cut },
    tier: s.tier,
    open_findings: s.open_findings,
    member_comments: s.member_comments,
    approved: s.approved,
    // Open threads are Ship's work only where the approval check is on (a person's approval stays in force, so the threads are what
    // is left to a person): elsewhere Ship works as it always has.
    threads: !holds ? [] : s.open_threads.map((t) => ({ id: t.id, comment: t.comment, path: t.path, author: t.author, canResolve: t.can_resolve })),
    holds: !holds ? "absent" : FAILED.has(holds.status.toLowerCase()) ? "fail" : DONE.has(holds.status.toLowerCase()) ? "pass" : "pending",
  };
}

const Answer = z.discriminatedUnion("kind", [z.object({ kind: z.literal("ok"), result: z.unknown() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() }), z.object({ kind: z.literal("failed"), error: z.string() }), z.object({ kind: z.literal("unknown") })]);



/** Whether a review of the fork's PR at `head` began: code review's run for it is waiting, running or done (a call that queued runs none could start is not a review). */
export async function forkReviewBegan(ctx: HostApi, repo: string, number: number, head: string, cutoff?: number): Promise<boolean> {
  const r = z.object({ runs: z.array(z.object({ head: z.string(), status: z.string() }).loose()) }).parse(await read(ctx, cutoff, REVIEW_RUNS.connection, REVIEW_RUNS.tool, { repo, number }));
  return r.runs.some((x) => x.head === head && ["queued", "running", "done"].includes(x.status));
}

/** Members' comments since the hand-off: `since`, the PR author's own and the repo's ignored logins left out. */
export type Comments = { since: string; author?: string; ignore: string[] };

/** Room a facts walk keeps for the caller's own commit and reply: past it the page walk is cut, and the rounds act only on a whole list. */
const READ_RESERVE_MS = 5_000;

export async function readFacts(ctx: HostApi, repo: string, number: number, comments?: Comments, cutoff?: number): Promise<Facts> {
  const args = { repo, number, ...(comments ? { comments: { since: comments.since, ...(comments.author ? { author: comments.author } : {}), ...(comments.ignore.length ? { ignore: comments.ignore } : {}) } } : {}) };
  // `pr_state` pages its checks to keep an agent's reply small; the facts judge every check, so each page is read too.
  // The pages must all be the same head: a push between them starts the walk again, and one that keeps moving leaves the
  // checks incomplete, which the rounds never act on.
  let last: z.infer<typeof State> | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = State.parse(await read(ctx, cutoff, STATE.connection, STATE.tool, args));
    last = first;
    let checks = first.checks;
    let after = first.next_checks_from;
    let moved = false;
    // A page that answered cut, a walk that stopped on a repeated cursor, and a page read at another head all leave the list
    // incomplete: the rounds act only on a list that is whole.
    let cut = first.checks_cut;
    const seen = new Set<string>();
    // Without a pass deadline (a facts read outside one), the call's own reserve still ends the walk; with one, the pass cut does.
    const callCut = ctx.call.deadline() - READ_RESERVE_MS;
    while (after !== undefined && !seen.has(after)) {
      // A PR with many check pages is read within the call's deadline: past this reserve the walk stops and the list is cut,
      // so a single PR's pagination can never run the pass over its deadline.
      if (cutoff === undefined ? Date.now() >= callCut : performance.now() >= cutoff) {
        cut = true;
        break;
      }
      seen.add(after);
      let answer: unknown;
      try {
        answer = await read(ctx, cutoff, STATE.connection, STATE.tool, { repo, number, checks_from: after });
      } catch (err) {
        // A check page the pass could not finish leaves the list incomplete, never the PR deferred: the rounds act on a cut list.
        if (cutoff !== undefined && isPassCut(err)) {
          cut = true;
          break;
        }
        throw err;
      }
      const more = State.parse(answer);
      if (more.head !== first.head) {
        moved = true;
        break;
      }
      cut ||= more.checks_cut;
      checks = [...checks, ...more.checks];
      after = more.next_checks_from;
    }
    if (moved) continue;
    return factsOf({ ...first, checks, checks_cut: cut || (after !== undefined && seen.has(after)) });
  }
  return factsOf({ ...last!, checks_cut: true });
}

/** A branch-sweep page: the branches the code host says may go, each at the tip to delete it from. */
export async function sweepPage(ctx: HostApi, repo: string, after?: string, cutoff?: number): Promise<{ branches: { branch: string; tip: string }[]; next?: string }> {
  const r = z.object({ branches: z.array(z.object({ branch: z.string(), tip: z.string() }).loose()), next: z.string().optional() }).parse(await read(ctx, cutoff, SWEEP.connection, SWEEP.tool, { repo, ...(after ? { after } : {}) }));
  return { branches: r.branches.map((b) => ({ branch: b.branch, tip: b.tip })), ...(r.next ? { next: r.next } : {}) };
}

/** Whether `login` may hand a PR to Ship: write access or more in the repository, never a bot. */
export async function isMember(ctx: HostApi, repo: string, login: string, cutoff?: number): Promise<boolean> {
  if (!login || login.endsWith("[bot]")) return false;
  return z.object({ member: z.boolean() }).loose().parse(await read(ctx, cutoff, PERMISSION.connection, PERMISSION.tool, { repo, login })).member;
}

/** The newest run of one workflow at a head: done (succeeded), failed (ended any other way), running, or none yet. */
export async function workflowRun(ctx: HostApi, repo: string, head: string, workflow: string, cutoff?: number): Promise<"done" | "failed" | "running" | "none"> {
  const r = z.object({ run: z.object({ status: z.string(), conclusion: z.string().nullable().optional() }).loose().nullable() }).loose().parse(await read(ctx, cutoff, WORKFLOW_RUN.connection, WORKFLOW_RUN.tool, { repo, head, workflow }));
  if (!r.run) return "none";
  if (r.run.status !== "completed") return "running";
  return r.run.conclusion === "success" ? "done" : "failed";
}

/** The approval check's verdict reason for a failing head, as Ship reads it. `null`: nothing to act on (judging, or no verdict). */
export async function carryWhy(ctx: HostApi, repo: string, number: number, head: string, cutoff?: number): Promise<"outage" | "approval" | "changes" | "substantive" | null> {
  const r = z.object({ reason: z.string().optional(), head: z.string().optional() }).loose().parse(await read(ctx, cutoff, CARRY_STATUS.connection, CARRY_STATUS.tool, { repo, number }));
  // The newest verdict is for another head: it says nothing of this one yet.
  if (r.head !== undefined && r.head !== head) return null;
  if (r.reason === "substantive") return "substantive";
  if (r.reason === "missing_approval") return "approval";
  if (r.reason === "changes_requested") return "changes";
  return r.reason === "outage" ? "outage" : null;
}

/**
 * Right before a merge or an enqueue: the approval check's stored verdict held to the PR as it stands now. The module says pass
 * for a repo it is off or observing for; one that is not installed passes only where no check is on the head (`absentOk`); any other
 * answer that can't be had, a refusal included, does not.
 */
export async function carryVerify(ctx: HostApi, repo: string, number: number, head: string, o: { absentOk: boolean }, cutoff?: number): Promise<{ pass: boolean; why: string }> {
  if (cutoff !== undefined && !roomIn(cutoff)) throw new PassCut("the approval check did not start inside the pass");
  const raw = cutoff === undefined ? await ctx.tools.call(VERIFY.connection, VERIFY.tool, { repo, number, head }) : await within(cutoff, ctx.tools.call(VERIFY.connection, VERIFY.tool, { repo, number, head }));
  if (raw === undefined) throw new PassCut("the approval check did not finish inside the pass");
  const a = Answer.parse(raw);
  // No approval check on this head and no module serving the tool (or none granted to Ship): Ship works without it. Where the check
  // is on the head, a refusal is not a pass.
  if (o.absentOk && a.kind === "refused" && (a.code === "unavailable" || a.code === "not_granted")) return { pass: true, why: "approval carry-forward is not installed" };
  if (a.kind !== "ok") return { pass: false, why: `the approval check could not be read: ${a.kind === "refused" ? a.why : a.kind === "failed" ? a.error : "no answer"}` };
  return z.object({ pass: z.boolean(), why: z.string() }).parse(a.result);
}
