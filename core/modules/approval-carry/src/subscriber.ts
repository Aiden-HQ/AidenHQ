// The module's three subscribers. One event is handled once, by its position (`deliveries`): the rows it changes and the effects
// it owes commit together, so a re-delivery returns exactly what the first one did.
//   on_github  the GitHub change feed: a PR's pushes, reviews, retargets and merge groups judge it again; `github.pr_state`
//              marks what drifted or still waits due (DB only); any event first retries a settings pass that has not finished
//              (it only records what is due: the open PRs, merge groups and kept dismissals).
//   on_core    the kernel's: a judge check that finished, and a change to this module's setting (a repo newly enabled or switched).
//   on_own     this module's events: a dismissal a person or Ship asked for, and a verdict a verify read found out of date.
//   on_due     the module's own `approval_carry.due` (owed by a snapshot or the pass before): due PRs, merge groups and kept
//              dismissals worked one per pass, with backoff.
import { deliverOnce, text, z, type HostApi } from "@aidenhq/core-sdk";
import { AppRequired, openPrs, type CallEffect } from "./checker.ts";
import { backOffWork, changedRepos, dismissNow, drain, evaluate, haveApp, markRepoDue, needApp, waitingForApp, moreDue, nextWork, groupClosed, groupRequested, outcome, settle, snapshot, type Emit } from "./evaluate.ts";

const Event = z.object({ position: z.string(), kind: z.string(), body: z.object({ resource: z.string().default(""), author: z.string().optional(), data: z.record(z.string(), z.unknown()).optional(), sandbox: z.string().optional() }).loose() });
const Stored = z.array(
  z.union([
    z.object({ position: z.string(), kind: z.literal("call"), connection: z.literal("github_checker"), tool: z.string(), args: z.record(z.string(), z.unknown()) }),
    z.object({ position: z.string(), kind: z.literal("emit"), event: z.literal("approval_carry.due"), body: z.record(z.string(), z.never()) }),
  ]),
);
type Effect = CallEffect | Emit;
type Ev = z.infer<typeof Event>;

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
 * A repo newly enabled, or whose mode or model changed, owes a judging of its open PRs. Only the list of open PRs is read (one
 * read, which also shows the checker App works): every PR, merge group and kept dismissal is recorded due and judged by the
 * due pass, never here. A repo whose read fails stays unseen, so the next event tries it again; the other repos carry on.
 */
async function settingsPass(ctx: HostApi, position: string): Promise<Effect[]> {
  let marked = false;
  const failed: string[] = [];
  const changed = await changedRepos(ctx);
  for (const repo of changed.repos) {
    try {
      await markRepoDue(ctx.db.query, repo, await openPrs(ctx, repo));
      await haveApp(ctx.db.query, repo);
      marked = true;
    } catch (err) {
      // The checker App missing is a set-up state: said once on the page, looked at again in an hour, never retried per event.
      if (err instanceof AppRequired) {
        await needApp(ctx.db.query, repo);
        continue;
      }
      console.error(`approval-carry: the settings pass for ${repo} could not read its open PRs; the next event tries it again`, err);
      failed.push(repo);
    }
  }
  await changed.seen(failed);
  return marked ? moreDue(ctx.db.query, position) : [];
}

/** One `approval_carry.due` is enough for an event: the settings pass and the event's own work may each owe it. */
const onceDue = (effects: Effect[]): Effect[] => effects.filter((e, i) => e.kind !== "emit" || effects.findIndex((x) => x.kind === "emit") === i);

export const onGithub = (input: unknown, ctx: HostApi) =>
  each(input, ctx, async (e) => {
    // The event's own work first: a snapshot prunes due rows of PRs it does not list, so it must not run after the pass that queued a newer listing.
    const own = await pausing(ctx, () => github(ctx, e, e.body.resource.toLowerCase()));
    return onceDue([...own, ...(await settingsPass(ctx, e.position))]);
  });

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
    // The item is chosen before the transaction: a failure backs off this very item, whatever else became due meanwhile.
    const work = e.kind === "approval_carry.due" ? await nextWork(ctx.db.query) : undefined;
    try {
      mine = await ctx.db.tx(async (tx) => {
        const owed = work ? await drain({ ...ctx, db: { ...ctx.db, query: tx.query } }, e.position, work) : [];
        await tx.query("insert into deliveries (position, effects) values ($1, $2)", [e.position, JSON.stringify(owed)]);
        return owed;
      });
    } catch (err) {
      // The checker App cannot read the repo: its set-up state is recorded (its due rows go) instead of a backoff.
      if (err instanceof AppRequired && err.repo) await needApp(ctx.db.query, err.repo);
      else if (work) {
        console.error(`approval-carry: judging ${work.kind === "pr" ? `${work.pr.repo}#${work.pr.number}` : `a ${work.kind}`} failed; it is tried again after a backoff`, err);
        await backOffWork(ctx.db.query, work);
      }
      mine = await moreDue(ctx.db.query, e.position);
      await ctx.db.query("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do nothing", [e.position, JSON.stringify(mine)]);
    }
    out.push(...mine);
  }
  return out;
}
