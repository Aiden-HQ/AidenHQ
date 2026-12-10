// The module's three subscribers. One event is handled once, by its position (`deliveries`): the rows it changes and the effects
// it owes commit together, so a re-delivery returns exactly what the first one did.
//   on_github  the GitHub change feed: a PR's pushes, reviews, retargets and merge groups judge it again; `github.pr_state`
//              marks what drifted or still waits due (DB only); any event first retries a settings pass that has not finished.
//   on_core    the kernel's: a judge check that finished, and a change to this module's setting (a repo newly enabled or switched).
//   on_own     this module's events: a dismissal a person or Ship asked for, and a verdict a verify read found out of date.
//   on_due     the module's own `approval_carry.due` (owed by a snapshot or the pass before): due PRs judged, with backoff.
import { deliverOnce, text, z, type HostApi } from "@aidenhq/core-sdk";
import { AppRequired, call, openPrs, pr as livePr, reviews as liveReviews, type CallEffect } from "./checker.ts";
import { backOff, bindingOf, changedRepos, drain, evaluate, haveApp, needApp, waitingForApp, moreDue, oldestDue, groupClosed, groupRequested, groupsAgain, outcome, settle, snapshot, type Emit } from "./evaluate.ts";
import { allRepos, readSetting, repoSetting } from "./settings.ts";

const Event = z.object({ position: z.string(), kind: z.string(), body: z.object({ resource: z.string().default(""), author: z.string().optional(), data: z.record(z.string(), z.unknown()).optional(), sandbox: z.string().optional() }).loose() });
const Stored = z.array(
  z.union([
    z.object({ position: z.string(), kind: z.literal("call"), connection: z.literal("github_checker"), tool: z.string(), args: z.record(z.string(), z.unknown()) }),
    z.object({ position: z.string(), kind: z.literal("emit"), event: z.literal("approval_carry.due"), body: z.record(z.string(), z.never()) }),
  ]),
);
type Effect = CallEffect | Emit;
type Ev = z.infer<typeof Event>;

const DISMISS_MESSAGE = "AidenHQ's approval check can't carry this approval to the current head; a fresh review is needed";

const events = (input: unknown): Ev[] =>
  z.object({ events: z.array(z.unknown()) }).parse(input).events.flatMap((e) => {
    const p = Event.safeParse(e);
    return p.success ? [p.data] : [];
  });

/** A read the checker App cannot send, met anywhere in an event's work: recorded as the repo's set-up state (the settings pass looks again in an hour) and the event is done, never retried. */
async function pausing(ctx: HostApi, work: () => Promise<Effect[]>): Promise<Effect[]> {
  try {
    return await work();
  } catch (err) {
    if (!(err instanceof AppRequired) || !err.repo) throw err;
    await needApp(ctx.db.query, err.repo);
    return [];
  }
}

async function each(input: unknown, ctx: HostApi, work: (e: Ev) => Promise<Effect[]>, pause = true): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const e of events(input)) out.push(...(await deliverOnce(ctx.db.query, e.position, (effects) => Stored.parse(effects), () => (pause ? pausing(ctx, () => work(e)) : work(e)))));
  return out;
}

const num = (e: Ev) => z.number().int().safeParse(e.body.data?.number).data;
const PR_KINDS = new Set(["pull_request.opened", "pull_request.synchronize", "pull_request.reopened", "pull_request.edited", "pull_request_review.submitted", "pull_request_review.dismissed"]);
const Group = z.object({ head: z.string(), base_ref: z.string().default(""), prs: z.array(z.object({ number: z.number(), head: z.string() })).default([]) });

/**
 * A repo newly enabled, or whose mode or model changed, judges its open PRs once. A repo whose reads fail part way keeps the checks
 * it already owes (their verdicts are stored) and stays unseen, so the next event tries it again; the other repos carry on.
 */
async function settingsPass(ctx: HostApi, position: string): Promise<CallEffect[]> {
  const out: CallEffect[] = [];
  const failed: string[] = [];
  const changed = await changedRepos(ctx);
  for (const repo of changed.repos) {
    try {
      const prs = await openPrs(ctx, repo);
      for (const p of prs) out.push(...(await evaluate(ctx, repo, p.number, position)));
      if (await waitingForApp(ctx.db.query, repo)) {
        out.push(...(await groupsAgain(ctx, repo, position)));
        out.push(...(await dismissPending(ctx, repo, position)));
      }
      await haveApp(ctx.db.query, repo);
    } catch (err) {
      // The checker App missing is a set-up state: said once on the page, looked at again in an hour, never retried per event.
      if (err instanceof AppRequired) {
        await needApp(ctx.db.query, repo);
        continue;
      }
      console.error(`approval-carry: the settings pass for ${repo} stopped part way; the next event tries it again`, err);
      failed.push(repo);
    }
  }
  await changed.seen(failed);
  return out;
}

export const onGithub = (input: unknown, ctx: HostApi) =>
  each(input, ctx, async (e) => [...(await settingsPass(ctx, e.position)), ...(await pausing(ctx, () => github(ctx, e, e.body.resource.toLowerCase())))]);

async function github(ctx: HostApi, e: Ev, repo: string): Promise<Effect[]> {
  // While the checker App is missing nothing can be read: snapshots and PRs wait, a merge group is only noted (it is never re-sent)
  // and a review's outcome (DB only) is still recorded; the settings pass checks the groups and PRs again once the App works.
  const paused = await waitingForApp(ctx.db.query, repo);
  if (e.kind === "github.pr_state") return paused ? [] : snapshot(ctx, repo, e.body.data, e.position);
  if (e.kind === "merge_group.closed") {
    await groupClosed(ctx, text(e.body.data?.head));
    return [];
  }
  if (e.kind === "merge_group.checks_requested") {
    const g = Group.safeParse(e.body.data);
    return g.success ? groupRequested(ctx, repo, g.data, e.position, paused) : [];
  }
  const n = num(e);
  // A title edit changes no binding; only a retarget does.
  if (!PR_KINDS.has(e.kind) || n === undefined || e.body.data?.changed === "title") return [];
  if (e.kind === "pull_request_review.submitted") await outcome(ctx, repo, n, text(e.body.author), text(e.body.data?.state), text(e.body.data?.head));
  if (paused) return [];
  return evaluate(ctx, repo, n, e.position);
}

export const onCore = (input: unknown, ctx: HostApi) =>
  each(input, ctx, async (e) => {
    if (e.kind === "check.finished" && e.body.sandbox) return settle(ctx, e.body.sandbox, e.position);
    if (e.kind === "settings.changed") return settingsPass(ctx, e.position);
    return [];
  });

const Dismiss = z.object({ repo: z.string(), number: z.number(), head: z.string(), review_ids: z.array(z.number()) });
const Reeval = z.object({ repo: z.string(), number: z.number() });

/** The dismissal made from live facts: only approvals the current failing verdict at that head still lists. */
async function dismissNow(ctx: HostApi, repo: string, number: number, head: string, requested: number[], position: string): Promise<CallEffect[]> {
  const set = repoSetting((await readSetting(ctx)).value, repo);
  if (set?.enabled !== true || set.mode !== "enforce") return [];
  // The failure must still be the PR's current verdict: bound to its live head, reviews, target and settings.
  const setting = await readSetting(ctx);
  const pr = await livePr(ctx, repo, number);
  if (pr.state !== "OPEN" || pr.head !== head) return [];
  const { binding } = await bindingOf(ctx, pr, repo, number, await liveReviews(ctx, repo, number), setting.rev);
  const v = (await ctx.db.query("select conclusion, uncovered from verdicts where repo = $1 and number = $2 and binding = $3 and mode = 'enforce'", [repo, number, binding])).rows[0];
  if (v?.conclusion !== "failure") return [];
  const uncovered = new Set(z.array(z.coerce.number()).parse(v.uncovered));
  const ids = requested.filter((id) => uncovered.has(id));
  if (!ids.length) return [];
  const reviewers = [...new Set((await ctx.db.query("select reviewer from baseline where review_id = any($1)", [ids])).rows.map((r) => text(r.reviewer)))];
  return [...ids.map((id) => call(position, "checker_dismiss_review", { repo, number, review_id: id, head, message: DISMISS_MESSAGE })), call(position, "checker_request_reviewers", { repo, number, reviewers })];
}

/** The dismissal a person or Ship asked for is never dropped: with the App gone the event finishes and the ask waits in `pending_dismissals` for the settings pass. */
async function dismiss(ctx: HostApi, e: Ev): Promise<CallEffect[]> {
  const d = Dismiss.safeParse(e.body.data);
  if (!d.success) return [];
  const { repo, number, head, review_ids } = d.data;
  try {
    return await dismissNow(ctx, repo, number, head, review_ids, e.position);
  } catch (err) {
    if (!(err instanceof AppRequired) || !err.repo) throw err;
    await needApp(ctx.db.query, err.repo);
    await ctx.db.query(
      "insert into pending_dismissals (repo, number, head, review_ids) values ($1, $2, $3, $4) on conflict (repo, number, head) do update set review_ids = array(select distinct unnest(pending_dismissals.review_ids || excluded.review_ids) order by 1), at = now()",
      [err.repo, number, head, review_ids],
    );
    return [];
  }
}

/** Dismissals kept while the checker App was gone, applied now it works; a refusal leaves every row for the next look. */
async function dismissPending(ctx: HostApi, repo: string, position: string): Promise<CallEffect[]> {
  const waiting = (await ctx.db.query("select number, head, review_ids from pending_dismissals where repo = $1 order by at", [repo])).rows;
  const out: CallEffect[] = [];
  for (const r of waiting) {
    const number = Number(r.number);
    const head = text(r.head);
    out.push(...(await dismissNow(ctx, repo, number, head, z.array(z.coerce.number()).parse(r.review_ids), position)));
    await ctx.db.query("delete from pending_dismissals where repo = $1 and number = $2 and head = $3", [repo, number, head]);
  }
  return out;
}

export const onOwn = (input: unknown, ctx: HostApi) =>
  each(input, ctx, async (e) => {
    if (e.kind === "approval_carry.dismiss_requested") return dismiss(ctx, e);
    if (e.kind === "approval_carry.reevaluate_requested") {
      const r = Reeval.safeParse(e.body.data);
      return r.success ? pausing(ctx, () => evaluate(ctx, r.data.repo.toLowerCase(), r.data.number, e.position)) : [];
    }
    return [];
  }, false); // each path pauses itself: a dismissal is kept until the App is back, a re-evaluation waits

// One transaction per event: the verdict, the due row and the effects it owes commit together. A judging that fails rolls all
// of that back; the PR is then backed off on its own and the event records only the ask for the next pass, so one failing PR
// never holds the others (nor poisons the event).
export async function onDue(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const e of events(input)) {
    const prior = (await ctx.db.query("select effects from deliveries where position = $1", [e.position])).rows[0];
    if (prior) {
      out.push(...Stored.parse(prior.effects));
      continue;
    }
    let mine: Effect[];
    try {
      mine = await ctx.db.tx(async (tx) => {
        const owed = e.kind === "approval_carry.due" ? await drain({ ...ctx, db: { ...ctx.db, query: tx.query } }, e.position) : [];
        await tx.query("insert into deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(owed)]);
        return owed;
      });
    } catch (err) {
      const failed = await oldestDue(ctx.db.query);
      // The checker App cannot read the repo: its set-up state is recorded (its due rows go) instead of a backoff.
      if (err instanceof AppRequired && err.repo) await needApp(ctx.db.query, err.repo);
      else {
        console.error(`approval-carry: judging ${failed ? `${failed.repo}#${failed.number}` : "a due PR"} failed; it is tried again after a backoff`, err);
        if (failed) await backOff(ctx.db.query, failed);
      }
      mine = await moreDue(ctx.db.query, e.position);
      await ctx.db.query("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do nothing", [e.position, JSON.stringify(mine)]);
    }
    out.push(...mine);
  }
  return out;
}
