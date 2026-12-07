// The module's view of GitHub: reads through `github_checker` (the checker App's connection), and the writes it owes as call effects.
import { z, type HostApi } from "@aidenhq/core-sdk";

export const CONTEXT = "aidenhq/approval-holds";
export const OBSERVE = "aidenhq/approval-holds (observe)";
const CHECKER = "github_checker";

export type CallEffect = { position: string; kind: "call"; connection: typeof CHECKER; tool: string; args: Record<string, unknown> };
export const call = (position: string, tool: string, args: Record<string, unknown>): CallEffect => ({ position, kind: "call", connection: CHECKER, tool, args });

const Pr = z.object({ state: z.enum(["OPEN", "CLOSED", "MERGED"]), head: z.string(), base_ref: z.string(), title: z.string().default(""), body: z.string().default("") });
const Reviews = z.object({ reviews: z.array(z.object({ id: z.number(), reviewer: z.string(), state: z.enum(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"]), commit: z.string(), at: z.string(), writer: z.boolean() })) });
const Compare = z.object({ status: z.enum(["ahead", "behind", "diverged", "identical"]), merge_base: z.string() });
const Commits = z.object({ commits: z.array(z.object({ sha: z.string(), message: z.string() })) });
const Threads = z.object({ comments: z.array(z.unknown()) });
const OpenPrs = z.object({ prs: z.array(z.object({ number: z.number(), head: z.string() })) });
export type PrFacts = z.infer<typeof Pr>;
export type ReviewFacts = z.infer<typeof Reviews>["reviews"];

/** A read tool's result: the kernel's envelope is `{ kind: "ok", result }`; anything else is a refusal or failure, and the delivery fails so it is tried again. */
async function read(ctx: HostApi, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const r = await ctx.tools.call(CHECKER, tool, args);
  const env = z.object({ kind: z.literal("ok"), result: z.unknown() }).safeParse(r);
  if (env.success) return env.data.result;
  throw new Error(`${CHECKER}.${tool} gave no result: ${JSON.stringify(r).slice(0, 200)}`);
}

export const pr = async (ctx: HostApi, repo: string, number: number) => Pr.parse(await read(ctx, "checker_pr", { repo, number }));
export const reviews = async (ctx: HostApi, repo: string, number: number) => Reviews.parse(await read(ctx, "checker_reviews", { repo, number })).reviews;
export const baseAt = async (ctx: HostApi, repo: string, number: number, at: string) => z.object({ base_ref: z.string() }).parse(await read(ctx, "checker_base_at", { repo, number, at })).base_ref;
export const commits = async (ctx: HostApi, repo: string, number: number) => Commits.parse(await read(ctx, "checker_commits", { repo, number })).commits;
export const threads = async (ctx: HostApi, repo: string, number: number) => Threads.parse(await read(ctx, "checker_threads", { repo, number })).comments;
export const openPrs = async (ctx: HostApi, repo: string) => OpenPrs.parse(await read(ctx, "checker_open_prs", { repo })).prs;

/** How `head` stands to `base` (a ref or a commit). A commit GitHub no longer holds (a force-pushed approval) comes back `diverged` with no merge base; any other failure throws, so the delivery is tried again. */
export const compare = async (ctx: HostApi, repo: string, base: string, head: string) => Compare.parse(await read(ctx, "checker_compare", { repo, base, head }));

/** The check run a verdict owes: a null conclusion is in progress. The summary is clipped to what GitHub keeps. */
export const checkRun = (position: string, mode: "observe" | "enforce", repo: string, sha: string, v: { conclusion: string | null; title: string; summary: string }): CallEffect =>
  call(position, "checker_check_run", { repo, sha, name: mode === "observe" ? OBSERVE : CONTEXT, conclusion: v.conclusion, title: v.title.slice(0, 250), summary: v.summary.slice(0, 60_000) });
