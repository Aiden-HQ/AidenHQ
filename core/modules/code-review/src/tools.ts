// The module's tools. Reads answer from its rows; the writes are its own: a check's result and the post's outcome
// (granted to the PR reviewer), an answer to a finding, and the owner's dismissal.
import type { HostApi } from "@aidenhq/core-sdk";
import { ENGINES, readConfig, type Entry } from "./config.ts";
import { answer, dismiss, FINDING_ID, SLUG } from "./findings.ts";
import { verdict } from "./rubric.ts";
import { readSetting } from "./settings.ts";
import { factsFor, failRun, recordReview, settlePost } from "./state.ts";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

async function config(ctx: HostApi) {
  return readConfig(await readSetting(ctx, "code_review"));
}
function ref(a: unknown): { repo: string; number: number } {
  const repo = isMap(a) ? text(a.repo).toLowerCase() : "";
  const number = isMap(a) ? a.number : undefined;
  if (!SLUG.test(repo) || typeof number !== "number" || !Number.isInteger(number)) throw new Error("give repo (owner/name) and number");
  return { repo, number };
}
const findingId = (a: unknown) => {
  const id = isMap(a) ? text(a.id) : "";
  if (!FINDING_ID.test(id)) throw new Error("give the finding's id");
  return id;
};
const by = (ctx: HostApi) => (ctx.call.ref ? `agent ${ctx.call.ref.agent}` : "owner");

/** The verdict for a PR head: what the merge rule and the review status read. */
export async function gate(input: unknown, ctx: HostApi) {
  const at = ref(input);
  const head = isMap(input) ? text(input.head) : "";
  if (!/^[0-9a-f]{7,64}$/.test(head)) throw new Error("give the head's sha");
  const entry: Entry | undefined = (await config(ctx)).repos.find((r) => r.repo === at.repo);
  return ctx.db.tx(async (tx) => verdict(await factsFor(tx, entry, at, head)));
}

export const codeReviewConfig = async (_a: unknown, ctx: HostApi) => {
  const c = await config(ctx);
  return { repos: c.repos.map((r) => ({ repo: r.repo, preset: r.preset, repo_class: r.repo_class, drafts: r.drafts, forks: r.forks, tiers: r.tiers })), errors: c.errors, engines: Object.fromEntries(Object.entries(ENGINES).map(([k, v]) => [k, v.efforts])) };
};

export const codeReviewFindings = async (a: unknown, ctx: HostApi) => {
  const at = ref(a);
  const { rows } = await ctx.db.query("select id, severity, path, line, title, outcome, outcome_reason from findings where repo = $1 and number = $2 order by (outcome is null) desc, id", [at.repo, at.number]);
  return { findings: rows };
};

export const codeReviewGate = gate;

/** A finished `code-review` check's result, recorded by the module itself (granted to no agent: the result reaches it as the PR reviewer's work). */
export const codeReviewRecord = async (a: unknown, ctx: HostApi) => {
  const run = isMap(a) ? text(a.run) : "";
  if (!run) throw new Error("give the run id");
  const failed = isMap(a) && typeof a.failed === "string" ? a.failed : undefined;
  if (failed !== undefined) return ctx.db.tx(async (tx) => (await failRun(tx, run, failed), { failed: run }));
  return ctx.db.tx((tx) => recordReview(tx, run, isMap(a) ? a.result : undefined));
};

export const codeReviewPosted = async (a: unknown, ctx: HostApi) => {
  const run = isMap(a) ? text(a.run) : "";
  const state = isMap(a) && a.state === "refused" ? "refused" : "posted";
  return ctx.db.tx(async (tx) => (await settlePost(tx, run, state, isMap(a) ? text(a.why) || undefined : undefined), { run, state }));
};

/** An agent's answer to an open finding, stored with no GitHub write. */
export const codeReviewResolve = async (a: unknown, ctx: HostApi) => {
  const at = { ...ref(a), id: findingId(a) };
  const ok = await ctx.db.tx((tx) => answer(tx, at, { word: isMap(a) ? text(a.word) : "", reason: isMap(a) ? text(a.reason) : "" }, by(ctx)));
  if (!ok) throw new Error(`finding ${at.id} isn't open on ${at.repo}#${at.number}`);
  return { resolved: at.id };
};

export const codeReviewDismiss = async (a: unknown, ctx: HostApi) => {
  const at = { ...ref(a), id: findingId(a) };
  const ok = await ctx.db.tx((tx) => dismiss(tx, at, isMap(a) ? text(a.reason) : "", by(ctx)));
  if (!ok) throw new Error(`finding ${at.id} isn't open on ${at.repo}#${at.number}`);
  return { dismissed: at.id };
};
