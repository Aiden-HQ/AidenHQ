// The only place Ship names the code host's tools (the github module's code host, C1):
//   facts   `github.pr_state({ repo, number })`: a read of one PR's merge-relevant state at its current head, with the code
//           host's own merge verdict (`merge`: merge, wait, fail or done), which already weighs checks, review and receipts.
//   merge   `github.pr_merge({ repo, number, head })`: the destructive, synchronous merge bound to the reviewed head. It
//           refuses with "wait: ..." or "fail: ..." until the merge rule holds, so Ship asks once the verdict says merge,
//           as its own module write: the github module declares it gated by that rule (`tools.gated`).
//   tier    `code_review.code_review_gate({ repo, number, head })`: code review's tier for the head, read once the PR is
//           ready to merge, for the repo's `by_tier` rule.
//   close   `github.pr_close({ repo, number })`.
//   member  `github_official.list_repository_collaborators({ owner, repo })`: who holds write access, for a `ship` label.
// Open findings and member comments are not in pr_state (C1b): Ship reads them as zero.
import { z, type HostApi } from "@aidenhq/core-sdk";

export const AGENT = "ship";
const STATE = { connection: "github", tool: "pr_state" } as const;
export const MERGE = { connection: "github", tool: "pr_merge" } as const;
/** The quiet-PR close: the code host's own PR close (`github.pr_close({ repo, number })`, destructive); an issue update refuses PRs. */
export const CLOSE = { connection: "github", tool: "pr_close" } as const;

const State = z.object({
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  head: z.string().min(1),
  head_ref: z.string().nullish().transform((v) => v ?? ""),
  draft: z.boolean().default(false),
  fork: z.boolean().default(false),
  labels: z.array(z.string()).default([]),
  merge_state: z.string().nullish().transform((v) => v ?? ""),
  // A person has approved this head and nobody asks for changes; absent from an older code host, which reads as not approved.
  approved: z.boolean().default(false),
  // The task that opened the PR (the code host's pr_tasks record), when an agent's task did: a fleet task PR.
  task: z.string().nullable().default(null),
  checks: z.array(z.object({ name: z.string(), status: z.string() })).default([]),
  // Not in pr_state today (code review's op and C1b); read as zero until the code host adds them.
  member_comments: z.number().int().min(0).default(0),
  merge: z.object({ do: z.enum(["merge", "wait", "fail", "done"]) }).loose(),
});

/** What Ship reads of a PR: the code host's state, reduced to the facts the rounds judge. */
export type Facts = {
  state: "open" | "closed" | "merged";
  head: string;
  headRef: string;
  draft: boolean;
  /** The head lives in another repository: Ship files no repair work for it. */
  fork: boolean;
  labels: string[];
  /** The task that opened the PR: set for a fleet task PR, which Ship adopts when it opens. */
  task: string | null;
  /** The code host's verdict at the head is `merge`: checks, review and receipts all pass. */
  ready: boolean;
  /** GitHub cannot merge it as it stands: a conflict with the base. */
  dirty: boolean;
  /** A person has signed the PR off at its head (and nobody asks for changes): a push would change what they approved. */
  approved: boolean;
  checks: { state: "green" | "red" | "pending"; failing: number };
  tier: "skip" | "trivial" | "standard" | "sensitive" | null;
  review: { passed: boolean; open_findings: number };
  member_comments: number;
};

const FAILED = new Set(["failure", "error", "cancelled", "timed_out", "action_required", "startup_failure"]);
const DONE = new Set(["success", "neutral", "skipped"]);

function factsOf(s: z.infer<typeof State>): Facts {
  const failing = s.checks.filter((c) => FAILED.has(c.status.toLowerCase())).length;
  const pending = s.checks.some((c) => !FAILED.has(c.status.toLowerCase()) && !DONE.has(c.status.toLowerCase()));
  return {
    state: s.state === "OPEN" ? "open" : s.state === "MERGED" ? "merged" : "closed",
    head: s.head,
    headRef: s.head_ref,
    draft: s.draft,
    fork: s.fork,
    labels: s.labels,
    task: s.task,
    ready: s.merge.do === "merge",
    dirty: s.merge_state.toUpperCase() === "DIRTY",
    approved: s.approved,
    checks: { state: failing ? "red" : pending ? "pending" : "green", failing },
    tier: null,
    // The code host's verdict weighs review and receipts: only "merge" (or already merged) means they passed.
    review: { passed: s.merge.do === "merge" || s.merge.do === "done", open_findings: 0 },
    member_comments: s.member_comments,
  };
}

const Answer = z.discriminatedUnion("kind", [z.object({ kind: z.literal("ok"), result: z.unknown() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() }), z.object({ kind: z.literal("failed"), error: z.string() }), z.object({ kind: z.literal("unknown") })]);

/** A read through the module's granted calls: the answer's value, or a loud failure naming why (the batch is retried). */
async function read(ctx: HostApi, connection: string, tool: string, args: unknown): Promise<unknown> {
  const a = Answer.parse(await ctx.tools.call(connection, tool, args));
  if (a.kind === "ok") return a.result;
  throw new Error(`${connection} ${tool}: ${a.kind === "refused" ? `${a.code}: ${a.why}` : a.kind === "failed" ? a.error : "no answer"}`);
}

const TIERS = ["skip", "trivial", "standard", "sensitive"] as const;
const Gate = z.object({ tier: z.enum(TIERS).optional() }).loose();

const readState = async (ctx: HostApi, repo: string, number: number) => State.parse(await read(ctx, STATE.connection, STATE.tool, { repo, number }));

/** Whether a person has approved the PR's head right now: the push gate's own read, with no tier or merge verdict asked. */
export async function readApproved(ctx: HostApi, repo: string, number: number): Promise<boolean> {
  return (await readState(ctx, repo, number)).approved;
}

export async function readFacts(ctx: HostApi, repo: string, number: number): Promise<Facts> {
  const f = factsOf(await readState(ctx, repo, number));
  // Only a PR ready to merge needs its tier: a repo code review doesn't watch answers none, and its `unwatched` rule applies.
  if (!f.ready) return f;
  return { ...f, tier: Gate.parse(await read(ctx, "code_review", "code_review_gate", { repo, number, head: f.head })).tier ?? null };
}

const Collaborators = z.array(z.object({ login: z.string(), permissions: z.object({ admin: z.boolean().optional(), maintain: z.boolean().optional(), push: z.boolean().optional() }).optional() }).loose());
/** Whether `login` may hand a PR to Ship: a collaborator with push (write) access or more, never a bot. */
export async function isMember(ctx: HostApi, repo: string, login: string): Promise<boolean> {
  if (login.endsWith("[bot]")) return false;
  const [owner = "", name = ""] = repo.split("/");
  const list = Collaborators.parse(await read(ctx, "github_official", "list_repository_collaborators", { owner, repo: name }));
  const c = list.find((x) => x.login.toLowerCase() === login.toLowerCase());
  return Boolean(c?.permissions?.admin || c?.permissions?.maintain || c?.permissions?.push);
}
