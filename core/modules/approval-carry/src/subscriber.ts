// The module's subscribers. One event is handled once, by its position (`deliveries`): the rows it changes and the effects it owes
// commit together, so a re-delivery returns exactly what the first one did. The event handlers (on_github, on_core, on_own) only
// record, in the database: each marks what is owed (a PR due, a repo listing, a kept dismissal) and owes one `approval_carry.due`.
// The due pass (on_due) is the one that reads GitHub, starts the judge and owes the check runs.
//   on_github  the GitHub change feed: a PR's pushes, reviews, retargets and merge groups mark it due; `github.pr_state` marks what
//              drifted or still waits due.
//   on_core    the kernel's: a judge check that finished (its result recorded, its PR due), and a change to this module's setting
//              (each enabled repo's open PRs are owed a listing).
//   on_own     this module's events: a dismissal a person or Ship asked for (kept until the pass applies it), and a verdict a verify
//              read found out of date (its PR due).
//   on_due     the module's own `approval_carry.due` and its minute tick (a backed-off item whose wait ended): due PRs, repo listings,
//              merge groups and kept dismissals worked one per event inside the pass's call, with a continuation when room runs out.
import { deliverBatch, deliverEach, text, z, type HostApi } from "@aidenhq/core-sdk";
import { AppRequired, type CallEffect } from "./checker.ts";
import { backOffWork, deferWork, drain, DUE, groupRequested, keepDismissal, moreDue, needApp, nextWork, owe, relist, retryApps, settle, snapshot, waitingForApp, type Emit, type Work } from "./queue.ts";
import { NoRoom, tickRoom } from "./room.ts";
import { groupClosed } from "./verdict.ts";

const Event = z.object({ position: z.string(), kind: z.string(), body: z.object({ resource: z.string().default(""), author: z.string().optional(), data: z.record(z.string(), z.unknown()).optional(), sandbox: z.string().optional() }).loose() });
const Stored = z.array(
  z.union([
    z.object({ position: z.string(), kind: z.literal("call"), connection: z.literal("github_checker"), tool: z.string(), args: z.record(z.string(), z.unknown()) }),
    z.object({ position: z.string(), kind: z.literal("emit"), event: z.literal("approval_carry.due"), body: z.record(z.string(), z.never()) }),
  ]),
);
type Effect = CallEffect | Emit;
type Ev = z.infer<typeof Event>;
type Tx = { query: HostApi["db"]["query"] };

const events = (input: unknown): Ev[] =>
  z.object({ events: z.array(z.unknown()) }).parse(input).events.flatMap((e) => {
    const p = Event.safeParse(e);
    return p.success ? [p.data] : [];
  });

/** A handler batch in one transaction: each event's rows and its stored effects commit together, so a crash never leaves rows without their wake. */
const record = async (input: unknown, ctx: HostApi, work: (c: HostApi, e: Ev) => Promise<Effect[]>): Promise<Effect[]> =>
  onceDue(await deliverBatch(ctx, events(input), (effects) => Stored.parse(effects), (e, tx: Tx) => work({ ...ctx, db: { ...ctx.db, query: tx.query } }, e)));

const num = (e: Ev) => z.number().int().safeParse(e.body.data?.number).data;
const PR_KINDS = new Set(["pull_request.opened", "pull_request.synchronize", "pull_request.reopened", "pull_request.edited", "pull_request_review.submitted", "pull_request_review.dismissed"]);
const Group = z.object({ head: z.string(), base_ref: z.string().default(""), prs: z.array(z.object({ number: z.number(), head: z.string() })).default([]) });

// The module clock (`ticks: minute`): the due pass runs on it, so backed-off work is picked up once its time comes.
const TICK = "approval-carry.tick";

/** One `approval_carry.due` is enough for a call: each event's own work may owe it. */
const onceDue = (effects: Effect[]): Effect[] => effects.filter((e, i) => e.kind !== "emit" || effects.findIndex((x) => x.kind === "emit") === i);

export const onGithub = (input: unknown, ctx: HostApi) =>
  record(input, ctx, (c, e) => github(c, e, e.body.resource.toLowerCase()));

async function github(ctx: HostApi, e: Ev, repo: string): Promise<Effect[]> {
  // While the checker App is missing nothing can be read: snapshots and PRs wait, a merge group is only noted (it is never re-sent),
  // and the due pass lists the repo's PRs and checks the groups once the App works.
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
  if (paused) return [];
  return owe(ctx, repo, n, e.position, { head: text(e.body.data?.head), baseRef: text(e.body.data?.base_ref), rerun: true });
}

export const onCore = (input: unknown, ctx: HostApi) =>
  record(input, ctx, async (c, e) => {
    if (e.kind === "check.finished" && e.body.sandbox) return settle(c, e.body.sandbox, e.position);
    if (e.kind === "settings.changed") return relist(c, e.position);
    return [];
  });

const Dismiss = z.object({ repo: z.string(), number: z.number(), head: z.string(), review_ids: z.array(z.number()) });
const Reeval = z.object({ repo: z.string(), number: z.number() });

async function dismiss(ctx: HostApi, e: Ev): Promise<Effect[]> {
  const d = Dismiss.safeParse(e.body.data);
  if (!d.success) return [];
  await keepDismissal(ctx.db.query, d.data.repo, d.data.number, d.data.head, d.data.review_ids);
  return [{ position: e.position, kind: "emit", event: DUE, body: {} }];
}

export const onOwn = (input: unknown, ctx: HostApi) =>
  record(input, ctx, async (c, e) => {
    if (e.kind === "approval_carry.dismiss_requested") return dismiss(c, e);
    if (e.kind === "approval_carry.reevaluate_requested") {
      const r = Reeval.safeParse(e.body.data);
      if (!r.success) return [];
      const repo = r.data.repo.toLowerCase();
      return (await waitingForApp(c.db.query, repo)) ? [] : owe(c, repo, r.data.number, e.position, { rerun: true });
    }
    return [];
  });

/** An item the pass could not finish: its transaction rolled back, and it is backed off (or deferred, or its App recorded missing) in a transaction of its own that also stores the event's delivery. */
class Cut extends Error {
  position: string;
  work: Work;
  constructor(position: string, work: Work, cause: unknown) {
    super("the pass cut an item", { cause });
    this.position = position;
    this.work = work;
  }
}

// The module's work pass, asked by `approval_carry.due` or its minute tick. One transaction per event: the verdict, the work row and the effects it owes commit together. A judging that fails rolls all
// of that back; the item is then backed off on its own and the event records only the ask for the next pass, so one failing PR
// never holds the others (nor poisons the event).
export async function onDue(input: unknown, ctx: HostApi): Promise<Effect[]> {
  const room = tickRoom(ctx);
  const handle = async (e: Ev, tx: Tx): Promise<Effect[]> => {
    // A pass that ran out of room stops starting items: this event and the rest still commit a continuation for what is owed.
    if (!room()) return moreDue(tx.query, e.position);
    // The clock also looks again at repos waiting for the checker App, so one comes back with no GitHub or settings event.
    if (e.kind === TICK) await retryApps(tx.query);
    const work = await nextWork(tx.query);
    if (!work || !room()) return work ? moreDue(tx.query, e.position) : [];
    try {
      return await drain({ ...ctx, db: { ...ctx.db, query: tx.query } }, e.position, work);
    } catch (err) {
      throw new Cut(e.position, work, err);
    }
  };
  for (;;) {
    try {
      return await deliverEach(ctx, events(input), (effects) => Stored.parse(effects), handle);
    } catch (err) {
      if (!(err instanceof Cut)) throw err;
      const { position, work, cause } = err;
      await ctx.db.tx(async (tx) => {
        // The read used the pass's room: the item waits a minute (never failed or backed off).
        if (cause instanceof NoRoom) await deferWork(tx.query, work);
        // The checker App cannot read the repo: its set-up state is recorded (its work rows go) instead of a backoff.
        else if (cause instanceof AppRequired && cause.repo) await needApp(tx.query, cause.repo);
        else {
          console.error(`approval-carry: judging ${work.kind === "pr" ? `${work.repo}#${work.number}` : `a ${work.kind === "listing" ? `listing of ${work.repo}` : work.kind}`} failed; it is tried again after a backoff`, cause);
          await backOffWork(tx.query, work);
        }
        const mine = await moreDue(tx.query, position);
        await tx.query("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do nothing", [position, JSON.stringify(mine)]);
      });
    }
  }
}
