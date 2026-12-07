// The module's three subscribers. One event is handled once, by its position (`deliveries`): the rows it changes and the effects
// it owes commit together, so a re-delivery returns exactly what the first one did.
//   on_github  the GitHub change feed: a PR's pushes, reviews, retargets and merge groups judge it again; `github.resync` repairs.
//   on_core    the kernel's: a judge check that finished, and a settings change that enables a repo or changes its mode or model.
//   on_own     this module's events: a dismissal a person or Ship asked for, and a verdict a verify read found out of date.
import { text, z, type HostApi } from "@aidenhq/core-sdk";
import { call, openPrs, type CallEffect } from "./checker.ts";
import { evaluate, groupClosed, groupRequested, outcome, resync, settle } from "./evaluate.ts";
import { allRepos, readSetting, repoSetting } from "./settings.ts";

const Event = z.object({ position: z.string(), kind: z.string(), body: z.object({ resource: z.string().default(""), author: z.string().optional(), data: z.record(z.string(), z.unknown()).optional(), sandbox: z.string().optional() }).loose() });
const Stored = z.array(z.object({ position: z.string(), kind: z.literal("call"), connection: z.literal("github_checker"), tool: z.string(), args: z.record(z.string(), z.unknown()) }));
type Ev = z.infer<typeof Event>;

const DISMISS_MESSAGE = "AidenHQ's approval check can't carry this approval to the current head; a fresh review is needed";

async function each(input: unknown, ctx: HostApi, work: (e: Ev) => Promise<CallEffect[]>): Promise<CallEffect[]> {
  const events = z.object({ events: z.array(z.unknown()) }).parse(input).events.flatMap((e) => {
    const p = Event.safeParse(e);
    return p.success ? [p.data] : [];
  });
  const out: CallEffect[] = [];
  for (const e of events) {
    const prior = (await ctx.db.query("select effects from deliveries where position = $1", [e.position])).rows[0];
    if (prior) {
      out.push(...Stored.parse(prior.effects));
      continue;
    }
    const effects = await work(e);
    await ctx.db.query("insert into deliveries (position, effects) values ($1, $2) on conflict do nothing", [e.position, JSON.stringify(effects)]);
    out.push(...effects);
  }
  return out;
}

const num = (e: Ev) => z.number().int().safeParse(e.body.data?.number).data;
const PR_KINDS = new Set(["pull_request.opened", "pull_request.synchronize", "pull_request.reopened", "pull_request.edited", "pull_request_review.submitted", "pull_request_review.dismissed"]);
const Group = z.object({ head: z.string(), base_ref: z.string().default(""), prs: z.array(z.object({ number: z.number(), head: z.string() })).default([]) });

export const onGithub = (input: unknown, ctx: HostApi) =>
  each(input, ctx, async (e) => {
    const repo = e.body.resource.toLowerCase();
    if (e.kind === "github.resync") return resync(ctx, repo, e.position);
    if (e.kind === "merge_group.closed") {
      await groupClosed(ctx, text(e.body.data?.head));
      return [];
    }
    if (e.kind === "merge_group.checks_requested") {
      const g = Group.safeParse(e.body.data);
      return g.success ? groupRequested(ctx, repo, g.data, e.position) : [];
    }
    const n = num(e);
    // A title edit changes no binding; only a retarget does.
    if (!PR_KINDS.has(e.kind) || n === undefined || e.body.data?.changed === "title") return [];
    if (e.kind === "pull_request_review.submitted") await outcome(ctx, repo, n, text(e.body.author), text(e.body.data?.state));
    return evaluate(ctx, repo, n, e.position);
  });

/** A repo newly enabled, or whose mode or model changed, evaluates its open PRs once, so switching on never leaves a PR waiting at "Expected". */
async function onSettings(ctx: HostApi, position: string): Promise<CallEffect[]> {
  const repos = allRepos((await readSetting(ctx)).value);
  const prior = new Map((await ctx.db.query("select repo, enabled, mode, model from repo_state")).rows.map((r) => [text(r.repo), r]));
  const out: CallEffect[] = [];
  for (const [repo, s] of Object.entries(repos)) {
    const p = prior.get(repo);
    const changed = s.enabled && (!p || p.enabled !== true || p.mode !== s.mode || p.model !== s.model);
    await ctx.db.query("insert into repo_state (repo, enabled, mode, model) values ($1, $2, $3, $4) on conflict (repo) do update set enabled = excluded.enabled, mode = excluded.mode, model = excluded.model", [repo, s.enabled, s.mode, s.model]);
    if (changed) for (const pr of await openPrs(ctx, repo)) out.push(...(await evaluate(ctx, repo, pr.number, position)));
  }
  await ctx.db.query("delete from repo_state where not (repo = any($1))", [Object.keys(repos)]);
  return out;
}

export const onCore = (input: unknown, ctx: HostApi) =>
  each(input, ctx, async (e) => {
    if (e.kind === "settings.changed") return onSettings(ctx, e.position);
    if (e.kind === "check.finished" && e.body.sandbox) return settle(ctx, e.body.sandbox, e.position);
    return [];
  });

const Dismiss = z.object({ repo: z.string(), number: z.number(), head: z.string(), review_ids: z.array(z.number()) });
const Reeval = z.object({ repo: z.string(), number: z.number() });

/** The dismissal a person or Ship asked for, made again from the stored verdict: only approvals the current failing verdict at that head still lists. */
async function dismiss(ctx: HostApi, e: Ev): Promise<CallEffect[]> {
  const d = Dismiss.safeParse(e.body.data);
  if (!d.success) return [];
  const { repo, number, head } = d.data;
  const set = repoSetting((await readSetting(ctx)).value, repo);
  if (set?.enabled !== true || set.mode !== "enforce") return [];
  const v = (await ctx.db.query("select conclusion, uncovered from verdicts where repo = $1 and number = $2 and head = $3 and mode = 'enforce' order by at desc limit 1", [repo, number, head])).rows[0];
  if (v?.conclusion !== "failure") return [];
  const uncovered = new Set(z.array(z.coerce.number()).parse(v.uncovered));
  const ids = d.data.review_ids.filter((id) => uncovered.has(id));
  if (!ids.length) return [];
  const reviewers = [...new Set((await ctx.db.query("select reviewer from baseline where review_id = any($1)", [ids])).rows.map((r) => text(r.reviewer)))];
  return [...ids.map((id) => call(e.position, "checker_dismiss_review", { repo, number, review_id: id, head, message: DISMISS_MESSAGE })), call(e.position, "checker_request_reviewers", { repo, number, reviewers })];
}

export const onOwn = (input: unknown, ctx: HostApi) =>
  each(input, ctx, async (e) => {
    if (e.kind === "approval_carry.dismiss_requested") return dismiss(ctx, e);
    if (e.kind === "approval_carry.reevaluate_requested") {
      const r = Reeval.safeParse(e.body.data);
      return r.success ? evaluate(ctx, r.data.repo.toLowerCase(), r.data.number, e.position) : [];
    }
    return [];
  });
