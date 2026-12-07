// The only place Ship names the code host's tools (the github module's `codehost/` port, built by the Task 5 lane). The
// shapes below are Ship's assumptions of that interface; when its signatures settle, only this file changes.
//   facts   `github.pr_facts({ repo, number })`: a read of one PR's merge-relevant state at its current head.
//   merge   `github.pr_merge({ repo, number, head_sha })`: the destructive, reviewed merge, bound to the reviewed head. The
//           code host refuses it while checks, review or receipts are missing, so Ship asks only once its own view is green.
//   member  `github_official.list_repository_collaborators({ owner, repo })`: who holds write access, for a `ship` label.
import { z, type HostApi } from "@aidenhq/core-sdk";

export const AGENT = "ship";
const FACTS = { connection: "github", tool: "pr_facts" } as const;
export const MERGE = { connection: "github", tool: "pr_merge" } as const;
/** The quiet-PR close: the code host's own PR close (`github.pr_close({ repo, number })`, destructive); an issue update refuses PRs. */
export const CLOSE = { connection: "github", tool: "pr_close" } as const;

export const Facts = z.object({
  state: z.enum(["open", "closed", "merged"]),
  head: z.string().min(1),
  draft: z.boolean().default(false),
  /** The head lives in another repository: Ship files no repair work for it. */
  fork: z.boolean().default(false),
  labels: z.array(z.string()).default([]),
  /** GitHub cannot merge it as it stands: a conflict with the base. */
  dirty: z.boolean().default(false),
  checks: z.object({ state: z.enum(["green", "red", "pending"]), failing: z.number().int().min(0).default(0) }),
  /** Code review's tier for this head, when it reviews the repo, and whether its gate passed. */
  tier: z.enum(["skip", "trivial", "standard", "sensitive"]).nullable().default(null),
  review: z.object({ passed: z.boolean(), open_findings: z.number().int().min(0).default(0) }).default({ passed: false, open_findings: 0 }),
  /** Members' review comments nobody answered yet. */
  member_comments: z.number().int().min(0).default(0),
});
export type Facts = z.infer<typeof Facts>;

const Answer = z.discriminatedUnion("kind", [z.object({ kind: z.literal("ok"), result: z.unknown() }), z.object({ kind: z.literal("refused"), code: z.string(), why: z.string() }), z.object({ kind: z.literal("failed"), error: z.string() }), z.object({ kind: z.literal("unknown") })]);

/** A read through the module's granted calls: the answer's value, or a loud failure naming why (the batch is retried). */
async function read(ctx: HostApi, connection: string, tool: string, args: unknown): Promise<unknown> {
  const a = Answer.parse(await ctx.tools.call(connection, tool, args));
  if (a.kind === "ok") return a.result;
  throw new Error(`${connection} ${tool}: ${a.kind === "refused" ? `${a.code}: ${a.why}` : a.kind === "failed" ? a.error : "no answer"}`);
}

export async function readFacts(ctx: HostApi, repo: string, number: number): Promise<Facts> {
  return Facts.parse(await read(ctx, FACTS.connection, FACTS.tool, { repo, number }));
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
