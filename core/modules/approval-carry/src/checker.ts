// The module's view of GitHub: reads through `github_checker` (the checker App's connection), and the writes it owes as call effects.
import { readTool, z, type HostApi } from "@aidenhq/core-sdk";
import { inWorkPass, readWithin } from "./room.ts";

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

// A failed read fails the delivery, so it is tried again; a read that uses the pass's room stops it as a deferral instead.
/** The checker App cannot send a read (not installed on the repo, removed, or not set up): the github module refuses it `app_required`. Every read raises it typed, so each caller records the set-up state instead of retrying. */
export class AppRequired extends Error {
  readonly repo: string;
  constructor(repo: string, message: string) {
    super(message);
    this.repo = repo;
  }
}
const read = async (ctx: HostApi, tool: string, args: Record<string, unknown>) => {
  try {
    // The work pass keeps a reserve for filing its effects; a tool's own read (Ship's verify, the board's overview) has its call's full time.
    if (!inWorkPass(ctx)) return await readTool(ctx, CHECKER, tool, args);
    return await readWithin(ctx, `reading ${tool}`, () => readTool(ctx, CHECKER, tool, args));
  } catch (err) {
    if (err instanceof Error && /\bapp_required\b/.test(err.message)) throw new AppRequired(typeof args.repo === "string" ? args.repo.toLowerCase() : "", err.message);
    throw err;
  }
};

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
