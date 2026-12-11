// Ship's duties on its tick, all in code (no agent run, no review), each a Ship call through the code host's gated writes:
//   quiet    a person's PR waiting on its author (a draft, or red checks, requested changes or a conflict, and no review asked
//            of anyone), quiet for the repo's quiet_pr_days (a draft twice as long), gets one nudge in fixed words naming the
//            date it closes; past that date (a later setting never moves it), it is closed, bound to the head the reminder was
//            given at, the author's last activity and the reminder being on the PR; the closing words follow the close's
//            delivered outcome (work.ts `onOutcome`). Author activity or new commits start the quiet spell over; a close that never landed sends
//            the reminder again.
//   sweep    once a day, the merged or closed PRs' head branches of the repos Ship works, each deleted at its tip.
//   due      the PRs whose next round is due (`adoptions.next_at`, which every round sets from what it waits on) or that have
//            intents waiting (`pending`), each in its own transaction (work.ts `workPr`): one that fails backs off alone.
import type { HostApi } from "@aidenhq/core-sdk";
import { deliverOnce, retryAtOf, z } from "@aidenhq/core-sdk";
import { CLOSE, DELETE_BRANCH, NOTE, readFacts, sweepPage } from "./codehost.ts";
import { CALL_COST_MS, DEFAULT_CALL_COST_MS, effectsCost, isPassCut, passDeadline, PassCut, roomIn } from "./deadline.ts";
import { health, passKey } from "./health.ts";
import { call, QUIET_MARKER, storedEffects, type Effect, type Query } from "./intake.ts";
import type { Cfg } from "./settings.ts";
import { quietCloseRef, workPr } from "./work.ts";

const DAILY = "20 hours";
const DUE_PER_PASS = 20;
/** A pass stops taking PRs past this many effects: with a round's few dozen at most and the daily duties' pages, a reply stays within the kernel's 500. */
const EFFECTS_PER_PASS = 150;
const BRANCH_COST_MS = CALL_COST_MS.branch_delete ?? DEFAULT_CALL_COST_MS;
const REMIND_COST_MS = CALL_COST_MS.pr_note ?? DEFAULT_CALL_COST_MS;
const CLOSE_COST_MS = CALL_COST_MS.pr_close ?? DEFAULT_CALL_COST_MS;
/** Room a pass keeps after its reads: the calls it returns are filed inline before the handler answers, inside the same deadline. */
const PASS_RESERVE_MS = 5_000;
/** Room a pass keeps past its last PR's round: its returned calls file inline, and its health and stuck PRs are told
 *  (health.ts `tracked`), all inside the call. A round still running past it is left to a later pass. */
const TAIL_RESERVE_MS = PASS_RESERVE_MS + 3_000;
/** What one returned call is given of that room: a pass stops returning calls once the rest can no longer file in time. */
const EFFECT_RESERVE_MS = 1_000;
const QUIET_PER_TICK = 100;
const SWEEP_PER_TICK = 100;
/** A reminder counts once GitHub holds it within this long of Ship asking for it (the wait runs from the ask). */
const REMINDER_LAG_MS = 3_600_000;
const DAILY_MS = 20 * 3_600_000;
const nudgeWords = (days: number, closeIn: number, author: string) => `This pull request has been quiet for ${days} days. It will be closed in ${closeIn} more days unless there is new activity from @${author}.`;

/** The pass's own state: `at` when a read met a budget GitHub said is used up (its reset, epoch ms), so the rest of the tick waits for the next one; `spent` the filing time its returned calls have already reserved; `stopped` when a phase ran out of room and left the rest to the next pass; `left` one duty's share of that filing time, so a backlog in one does not starve the next; `cut` the pass's one monotonic deadline; `more` when it left work for the next pass at once, unless `failed`. */
type Halt = { at?: number; spent: number; stopped?: boolean; left?: number | undefined; cut: number; more: boolean; failed: boolean };

/** The filing time the pass can still spend before its deadline. */
const roomLeft = (halt: Halt) => halt.cut - performance.now() - halt.spent;
/** Where a read stops: the pass deadline less the filing time already reserved, so a later read never spends the room the calls
 *  the pass keeps still need to file. */
const readCut = (halt: Halt) => halt.cut - Math.max(0, halt.spent);
/** Whether any call effect still fits before the pass deadline. */
const roomForCalls = (halt: Halt) => roomLeft(halt) > 0;
/** Whether one item's calls fit the pass and this duty's share of it. */
const fitsEffect = (halt: Halt, cost: number) => cost <= Math.max(0, roomLeft(halt)) && (halt.left === undefined || cost <= halt.left);
/** One duty's share of the remaining filing time: a duty with a long backlog leaves the duties after it a turn. */
const shareOfRoom = (halt: Halt, duties: number) => Math.floor(Math.max(0, roomLeft(halt)) / Math.max(1, duties));

/** One item's part of the tick: a vendor read that fails is logged and that item skipped, never the tick (the next one tries again). A read refused until a reset ends the loop: `undo` gets the items it never reached. A read the pass cannot finish is a deferral, never a failure. */
async function each<T>(ctx: HostApi, what: string, items: T[], fn: (item: T, halt: Halt) => Promise<Effect[]>, halt: Halt, undo?: (unreached: T[]) => Promise<void>): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const [i, item] of items.entries()) {
    // This item's reads and calls must still fit the pass deadline and this duty's share of the filing time.
    if (halt.stopped || (halt.left !== undefined && halt.left <= 0) || !roomIn(halt.cut) || !roomForCalls(halt)) {
      halt.stopped = true;
      break;
    }
    try {
      // The item checks the same budget before it writes: re-checking here could drop a call whose row is already marked sent.
      const got = await fn(item, halt);
      const cost = effectsCost(got);
      out.push(...got);
      halt.spent += cost;
      if (halt.left !== undefined) halt.left -= cost;
      // Outside the duty's transaction: Ship's own bookkeeping never aborts the work it follows.
      await health.passed(ctx.db, `${what} ${passKey(item)}`).catch(() => undefined);
    } catch (err) {
      if (isPassCut(err)) {
        // The read did not finish inside the pass: the item and the rest are left for the next one, not failed.
        halt.stopped = true;
        break;
      }
      // A budget GitHub said is used up refuses every read until its reset: the rest of the tick would only meet it again.
      const at = retryAtOf(err);
      if (at !== undefined) {
        halt.at = at;
        halt.stopped = true;
        await undo?.(items.slice(i));
        break;
      }
      await health.failed(ctx.db, `${what} ${passKey(item)}`, err).catch(() => undefined);
      console.error(`ship: the tick skipped ${what} ${JSON.stringify(item)}: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
    }
  }
  return out;
}

/** Whether a daily duty is due, claiming it when it is; a duty left partway waits out `wait_until`, then continues. */
async function due(q: Query, name: string): Promise<boolean> {
  return (await q(`insert into duties (name, at) values ($1, now())
    on conflict (name) do update set at = now()
    where (duties.wait_until is not null and duties.wait_until <= now()) or (duties.wait_until is null and duties.at < now() - interval '${DAILY}')
    returning name`, [name])).rowCount > 0;
}
/** A duty that stopped partway is due next pass; one repeatedly cut waits out the same doubling backoff as a deferred PR, never a hot loop. */
async function deferDuty(q: Query, name: string, o: { backoff: boolean }): Promise<void> {
  if (!o.backoff) {
    await q("update duties set wait_until = now() where name = $1", [name]);
    return;
  }
  await q(`update duties set deferrals = deferrals + 1,
      wait_until = case when deferrals = 0 then now() else now() + least(power(2, deferrals), 60) * interval '1 second' end
    where name = $1`, [name]);
}
/** A duty that finished its whole share is due again after the daily wait. */
const finishedDuty = (q: Query, name: string) => q("update duties set deferrals = 0, wait_until = null where name = $1", [name]);

const Watched = z.object({
  repo: z.string(),
  number: z.number(),
  author: z.string(),
  draft: z.boolean(),
  activity: z.string(),
  quiet_ms: z.number(),
  nudged_at: z.string().nullable(),
  nudged_ms: z.number().nullable(),
  nudge_head: z.string().nullable(),
  closing_ms: z.number().nullable(),
  /** How long past the close date the reminder promised (negative before it). */
  overdue_ms: z.number().nullable(),
});

async function quiet(q: Query, ctx: HostApi, position: string, cfg: Cfg, halt: Halt): Promise<Effect[]> {
  const { rows } = await q(
    `select repo, number, author, draft, to_json(activity) #>> '{}' as activity, (extract(epoch from now() - activity) * 1000)::float8 as quiet_ms,
       to_json(nudged_at) #>> '{}' as nudged_at, (extract(epoch from now() - nudged_at) * 1000)::float8 as nudged_ms, nudge_head,
       (extract(epoch from now() - closing_at) * 1000)::float8 as closing_ms, (extract(epoch from now() - close_by) * 1000)::float8 as overdue_ms
     from watched order by checked_at nulls first, activity`,
  );
  let full = false;
  let count = 0;
  const out = await each(ctx, "quiet PR", rows.map((r) => Watched.parse(r)), async (w, scan) => {
    const out: Effect[] = [];
    const where = [w.repo, w.number];
    // Every row the scan reaches moves to the back of the next scan, so one this pass could not act on (or only read) never starves the rest.
    await q("update watched set checked_at = now() where repo = $1 and number = $2", where);
    const days = cfg.of(w.repo);
    if (!days?.enabled || days.quiet_pr_days === null) return out;
    const window = days.quiet_pr_days * 86_400_000 * (w.draft ? 2 : 1);
    const pr = { repo: w.repo, number: w.number };
    // A close asked for on an earlier day that never landed (refused, or the reminder never reached GitHub): remind again.
    if (w.closing_ms !== null) {
      if (w.closing_ms < DAILY_MS) return out;
      await q("update watched set nudged_at = null, nudge_head = null, closing_at = null, close_by = null where repo = $1 and number = $2", where);
      w = { ...w, nudged_at: null, nudged_ms: null, nudge_head: null, overdue_ms: null };
    }
    const remind = w.nudged_ms === null && w.quiet_ms >= window;
    const close = w.nudged_ms !== null && w.overdue_ms !== null && w.overdue_ms >= 0;
    if (!remind && !close) return out;
    if (full) return out;
    const f = await readFacts(ctx, w.repo, w.number, undefined, readCut(halt));
    // A closed PR, or a fleet task's or an app publication's (a watch the feed's baseline snapshot started), is not watched.
    if (f.state !== "open" || f.task !== null || f.published) {
      await q("delete from watched where repo = $1 and number = $2", where);
      return out;
    }
    // A PR waiting on a reviewer, or a ready one with nothing left to its author, is the maintainers' to move: no nudge, no close.
    // A red list that could not be read whole may hide the green re-run that judges the head: it is never the author's work to nudge or close.
    if (f.reviewRequested || !(f.draft || (f.checks.state === "red" && f.checks.complete) || f.changesRequested || f.dirty)) return out;
    if (remind) {
      // A reminder this pass cannot file is left for the next one, before its row is marked nudged.
      if (!fitsEffect(scan, REMIND_COST_MS)) {
        scan.stopped = true;
        return out;
      }
      out.push(call(position, NOTE, { ...pr, marker: QUIET_MARKER, body: nudgeWords(Math.floor(w.quiet_ms / 86_400_000), days.quiet_pr_days * (w.draft ? 2 : 1), w.author) }));
      await q("update watched set nudged_at = now(), nudge_head = $3, close_by = now() + $4 * interval '1 millisecond' where repo = $1 and number = $2", [...where, f.head, window]);
    } else if (f.head !== w.nudge_head) {
      // New commits since the reminder: the PR is active, and its quiet spell starts over.
      await q("update watched set activity = now(), nudged_at = null, nudge_head = null, close_by = null where repo = $1 and number = $2", where);
    } else {
      // A close this pass cannot file is left for the next one, before its row is marked closing.
      if (!fitsEffect(scan, CLOSE_COST_MS)) {
        scan.stopped = true;
        return out;
      }
      // The row stays until the code host confirms the close (then its closing note is posted). The close is bound to the
      // head the reminder was given at, the author's quiet spell, and the reminder itself being on the PR in time.
      await q("update watched set closing_at = now() where repo = $1 and number = $2", where);
      const by = new Date(Date.parse(w.nudged_at ?? "") + REMINDER_LAG_MS).toISOString();
      out.push(call(position, CLOSE, { ...pr, head: w.nudge_head, quiet_since: new Date(w.activity).toISOString(), reminded: { marker: QUIET_MARKER, by } }, quietCloseRef(w.repo, w.number)));
    }
    if (out.length && ++count >= QUIET_PER_TICK) full = true;
    return out;
  }, halt);
  if (full || halt.stopped) {
    halt.more = true;
    await deferDuty(q, "quiet", { backoff: halt.stopped === true && !full });
  } else await finishedDuty(q, "quiet");
  return out;
}

async function sweep(q: Query, ctx: HostApi, position: string, cfg: Cfg, halt: Halt): Promise<Effect[]> {
  // The repos Ship works: its own entries and every repo it has adopted a PR on (the fleet's `org/*` names no list).
  const listed = z.object({ repos: z.record(z.string(), z.unknown()).optional() }).loose().catch({}).parse(cfg.raw).repos ?? {};
  const adopted = (await q("select distinct repo from adoptions")).rows.map((r) => String(r.repo));
  const repos = [...new Set([...Object.keys(listed), ...adopted].map((r) => r.toLowerCase()))].filter((r) => cfg.of(r)?.enabled).sort();
  // Where the last pass stopped: a short call must resume there, never start again at the first sorted repository, or the ones
  // after it stay unreached. A configured repo that has gone resumes at the next one that remains.
  const cursor = z.object({ repo: z.string(), page: z.string().nullable() }).optional().parse((await q("select repo, page from sweep_cursor")).rows[0]);
  const from = cursor === undefined ? 0 : repos.findIndex((r) => r >= cursor.repo);
  const start = from < 0 ? 0 : from;
  const reached = (repo: string, page?: string) =>
    q("insert into sweep_cursor (one, repo, page) values (true, $1, $2) on conflict (one) do update set repo = excluded.repo, page = excluded.page", [repo, page ?? null]);
  let left = SWEEP_PER_TICK;
  let stopped = false;
  let resume: { repo: string; page?: string | undefined } | undefined;
  const out: Effect[] = [];
  for (let i = start; i < repos.length && !stopped; i++) {
    const repo = repos[i];
    if (repo === undefined) break;
    let after = i === start && cursor !== undefined && cursor.repo === repo ? cursor.page ?? undefined : undefined;
    for (;;) {
      // A page starts only when at least one branch delete still fits this duty's share of the pass and the day's sweep cap.
      const fitNow = () => Math.max(0, Math.min(left, Math.floor(Math.max(0, roomLeft(halt)) / BRANCH_COST_MS), halt.left === undefined ? Infinity : Math.floor(Math.max(0, halt.left) / BRANCH_COST_MS)));
      if (halt.stopped || fitNow() < 1) {
        resume = { repo, page: after };
        stopped = true;
        break;
      }
      const before = after;
      let page: Awaited<ReturnType<typeof sweepPage>>;
      try {
        page = await sweepPage(ctx, repo, after, readCut(halt));
      } catch (err) {
        // The page did not come back inside the pass: the cursor stays before it, so the next pass reads it whole.
        if (!isPassCut(err)) throw err;
        resume = { repo, page: before };
        stopped = true;
        break;
      }
      // A slow read can use the rest of the room: nothing is taken from a page the pass can no longer afford.
      const fit = Math.min(page.branches.length, fitNow());
      if (fit > 0) {
        for (const b of page.branches.slice(0, fit)) out.push(call(position, DELETE_BRANCH, { repo, branch: b.branch, tip: b.tip }));
        halt.spent += fit * BRANCH_COST_MS;
        left -= fit;
        if (halt.left !== undefined) halt.left -= fit * BRANCH_COST_MS;
      }
      if (page.branches.length > fit) {
        // A page only partly taken is read again next pass (deleting a branch again is harmless): its cursor would lose the rest.
        resume = { repo, page: before };
        stopped = true;
        break;
      }
      after = page.next;
      if (after === undefined) break;
    }
    const next = repos[i + 1];
    if (!stopped && next !== undefined && (left <= 0 || (halt.left !== undefined && halt.left < BRANCH_COST_MS) || roomLeft(halt) < BRANCH_COST_MS)) {
      resume = { repo: next };
      stopped = true;
    }
  }
  if (resume !== undefined) await reached(resume.repo, resume.page);
  else await q("delete from sweep_cursor");
  if (stopped) {
    halt.more = true;
    await deferDuty(q, "sweep", { backoff: true });
  } else await finishedDuty(q, "sweep");
  return out;
}

/** The PRs a work pass has something to do for now (`due` is when they became due): the one predicate the pass selects by (`duePrs`)
 *  and `wake` asks, so an event never wakes a pass that would find nothing. */
export const DUE_PRS = `(
  select repo, number, due from (
    select repo, number, ready_at as due from pending p where ready_at <= now()
      -- A PR backing off after a failure waits whole: an intent recorded since does not cut its backoff short.
      and not exists (select 1 from pending o where o.repo = p.repo and o.number = p.number and o.tries > 0 and o.ready_at > now())
      and not exists (select 1 from adoptions a where a.repo = p.repo and a.number = p.number and a.fails > 0 and a.next_at > now())
      -- A PR a pass deferred waits whole too: an intent recorded since does not cut its backoff short.
      and not exists (select 1 from adoptions a where a.repo = p.repo and a.number = p.number and a.deferrals > 0 and a.next_at > now())
    union all
    select repo, number, next_at from adoptions a where state <> 'closed' and next_at <= now()
      and not exists (select 1 from pending p where p.repo = a.repo and p.number = a.number and p.ready_at > now())
  ) u where not exists (select 1 from round_claims c where c.repo = u.repo and c.number = u.number and c.until > now())
) d`;

/**
 * The work pass's PRs: those due a round, and those with intents waiting, longest due first, a page a pass. Each is worked in its own
 * transaction, its effects kept under its own key (`<pass>|<repo>#<n>`) so a pass tried again returns them and works the rest. One
 * that fails is rolled back alone and backs off (doubling to an hour, or to the reset GitHub named), and its intents wait with it.
 * One whose round outlives its share of the call (a huge PR's slow reads) is left running, its claim still standing: the pass
 * returns in time, and the PR backs off the same way: without it, the oldest due PR ran every pass out and nothing behind it moved.
 */
async function duePrs(ctx: HostApi, position: string, cfg: Cfg, halt: Halt): Promise<Effect[]> {
  const out: Effect[] = [];
  // Only the PRs' own receipts (`<pass>|<repo>#<n>`): a daily duty's is returned by its own `deliverOnce`.
  const prior = (await ctx.db.query("select position, effects from deliveries where position like $1 order by position", [`${position}|%#%`])).rows;
  const done = new Set(prior.map((r) => String(r.position)));
  for (const r of prior) out.push(...storedEffects(r.effects));
  halt.spent += effectsCost(out);
  const { rows } = await ctx.db.query(`select repo, number from ${DUE_PRS} group by repo, number order by min(due), repo, number limit ${DUE_PER_PASS}`);
  if (rows.length === DUE_PER_PASS) halt.more = true;
  // A round starting with room before the tail is left behind there. One that would start with less than a call's filing room
  // has already lost the tail, and a short call's tail is behind it: it gets the pass's own deadline (where its reads and calls
  // stop) and that one call's room, so its cut is a deferral, never a round abandoned before it ran.
  const tail = ctx.call.deadline() - TAIL_RESERVE_MS;
  const roundCut = () => (tail - Date.now() > EFFECT_RESERVE_MS ? tail : ctx.call.deadline() - PASS_RESERVE_MS + EFFECT_RESERVE_MS);
  for (const r of rows) {
    const pr = { repo: String(r.repo), number: Number(r.number) };
    const key = `${position}|${pr.repo}#${pr.number}`;
    if (done.has(key)) continue;
    if (!roomIn(halt.cut) || out.length >= EFFECTS_PER_PASS || !roomForCalls(halt)) {
      halt.more = true;
      halt.stopped = true;
      break;
    }
    const where = [pr.repo, pr.number];
    try {
      await ctx.db.query(
        "insert into round_claims (repo, number, until) values ($1, $2, now() + interval '1 minute') on conflict (repo, number) do update set tries = round_claims.tries + 1, until = now() + least(power(2, round_claims.tries), 60) * interval '1 minute'",
        where,
      );
      // A round left behind must never commit: its effects would be stored under this pass, which has already answered without them.
      // The last step before its commit checks, so leaving it and committing it exclude each other.
      const fate: { now: "running" | "committing" | "left" } = { now: "running" };
      const round = ctx.db.tx(async ({ query: q }) => {
        const got = await deliverOnce(q, key, storedEffects, async () => {
          const effects = await workPr(q, ctx, position, pr, cfg, readCut(halt), () => roomLeft(halt), ctx.db.query);
          // The PR's calls are admitted whole: one that does not fit the pass reserve leaves the PR (and its transaction) for the next pass.
          if (!fitsEffect(halt, effectsCost(effects))) throw new PassCut(`the calls of ${passKey(pr)} do not fit the pass`);
          return effects;
        });
        await q("delete from round_claims where repo = $1 and number = $2", where);
        if (fate.now === "left") throw new Error("the round was left behind");
        fate.now = "committing";
        return got;
      });
      let got = await within(round, roundCut());
      // Already committing: its answer is moments away, and it is this pass's.
      if (got === undefined && fate.now === "committing") got = await round;
      if (got === undefined) {
        fate.now = "left";
        // Its transaction rolls back when the call ends; the claim backs it off, so the next pass starts on the PRs after it.
        round.catch(() => undefined);
        halt.more = true;
        halt.stopped = true;
        await health.failed(ctx.db, `the round of ${passKey(pr)}`, new Error("its round outlived the work pass's call and backs off")).catch(() => undefined);
        console.error(`ship: the round of ${passKey(pr)} outlived the work pass's call and backs off`);
        break;
      }
      out.push(...got);
      halt.spent += effectsCost(got);
      await ctx.db.query("update adoptions set deferrals = 0 where repo = $1 and number = $2", [pr.repo, pr.number]).catch(() => undefined);
      await health.passed(ctx.db, `the round of ${passKey(pr)}`).catch(() => undefined);
    } catch (err) {
      // A read or round the pass could not finish is no failure: the PR stays due and the next pass takes it, with a backoff once repeated.
      if (isPassCut(err)) {
        // The first cut asks for one more pass at once (an ordinary wait may be hours away), and each repeat backs off. A PR not adopted
        // yet has no row to hold that: its intent itself backs off, so its work cannot stay immediately due and ask for a pass forever.
        await ctx.db.query(`update adoptions set deferrals = deferrals + 1,
            next_at = case when deferrals = 0 then now() else now() + least(power(2, deferrals), 60) * interval '1 second' end
          where repo = $1 and number = $2`, [pr.repo, pr.number]);
        // The deferral is what waits now: the round's claim (for one that outlives the call) must not hold this PR back for a minute.
        await ctx.db.query("delete from round_claims where repo = $1 and number = $2", [pr.repo, pr.number]);
        await ctx.db.query(`update pending set tries = tries + 1,
            ready_at = now() + least(power(2, tries), 60) * interval '1 second'
          where repo = $1 and number = $2 and not exists (select 1 from adoptions a where a.repo = $1 and a.number = $2)`, [pr.repo, pr.number]);
        halt.more = true;
        halt.stopped = true;
        break;
      }
      // GitHub's budget is used up until a known reset: the PR waits for it, as does the rest of the pass.
      const at = retryAtOf(err);
      const wait = [pr.repo, pr.number, at ?? null];
      // The rows below back it off instead.
      await ctx.db.query("delete from round_claims where repo = $1 and number = $2", where);
      await ctx.db.query("update adoptions set fails = fails + 1, next_at = coalesce(to_timestamp($3::double precision / 1000), now() + least(power(2, fails), 60) * interval '1 minute') where repo = $1 and number = $2", wait);
      await ctx.db.query("update pending set tries = tries + 1, ready_at = coalesce(to_timestamp($3::double precision / 1000), now() + least(power(2, tries), 60) * interval '1 minute') where repo = $1 and number = $2", wait);
      if (at !== undefined) {
        halt.at = at;
        break;
      }
      await health.failed(ctx.db, `the round of ${passKey(pr)}`, err).catch(() => undefined);
      halt.failed = true;
      console.error(`ship: the round of ${passKey(pr)} failed and backs off: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
    }
  }
  return out;
}

/** `p`'s answer, or undefined once `deadline` (epoch ms) passes first. */
async function within<T>(p: Promise<T>, deadline: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((r) => void (timer = setTimeout(r, Math.max(0, deadline - Date.now()), undefined)));
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The tick's handler, and `ship.due`'s (`asked`: the event handlers' ask, which runs no daily duty); nothing runs while Ship
 *  is paused. Its effects stay within a subscriber reply's 500 (a daily duty pages: what it leaves is due on the next tick).
 *  `reserved` is the filing time the effects of earlier events in the same delivery already hold: this pass treats it as spent,
 *  so a batch never returns more calls than its one call can file. */
export async function onTick(ctx: HostApi, raw: unknown, cfg: Cfg, asked = false, reserved = 0): Promise<{ effects: Effect[]; more: boolean; failed: boolean }> {
  const position = z.object({ position: z.string() }).loose().parse(raw).position;
  // Paused, nothing runs and the intents wait (an opening or a hand-off adopts once Ship resumes, as it would have).
  if (cfg.paused) return { effects: [], more: false, failed: false };
  // One deadline for the whole pass, on the monotonic clock: every phase below checks the same instant.
  const halt: Halt = { spent: Math.max(0, reserved), cut: passDeadline(ctx), more: false, failed: false };
  const out = await duePrs(ctx, position, cfg, halt);
  if (asked) return { effects: out, more: halt.more, failed: halt.failed };
  const duties = [["quiet", quiet], ["sweep", sweep]] as const;
  for (const [i, [name, duty]] of duties.entries()) {
    // With GitHub's budget used up, a daily duty is not claimed (its reads would all be refused); one it stopped partway is claimed again by the next tick.
    // So does one the PRs' rounds left too little of the reply for.
    // A duty this pass already ran (a retried pass) returns what it owed whatever is left now.
    const ran = (await ctx.db.query("select 1 from deliveries where position = $1", [`${position}|${name}`])).rows.length > 0;
    // Each duty is offered its own share of the calls the pass can still file: one that stops partway leaves the ones after it
    // their turn, so a long quiet scan no longer skips the branch sweep (and a short sweep no longer starves the quiet duty).
    const share = ran ? undefined : shareOfRoom(halt, duties.length - i);
    halt.stopped = false;
    // A daily duty does not start with GitHub's budget used up, a full reply, or less than one call's room left.
    if (!ran && (halt.at !== undefined || out.length >= EFFECTS_PER_PASS || !roomIn(halt.cut) || !roomForCalls(halt) || share === 0)) {
      if (halt.at === undefined) halt.more = true;
      continue;
    }
    halt.left = share;
    const owed = await ctx.db.tx(({ query: q }) => deliverOnce(q, `${position}|${name}`, storedEffects, async () => {
      if (!(await due(q, name))) return [];
      const mine = await duty(q, ctx, position, cfg, halt);
      if (halt.at !== undefined) await deferDuty(q, name, { backoff: false });
      return mine;
    }));
    out.push(...owed);
    halt.left = undefined;
    // A retried pass returns a stored duty's effects without running it: those calls count against what is left now. A duty that
    // ran has already costed them as it went.
    if (ran) halt.spent += effectsCost(owed);
  }
  return { effects: out, more: halt.more, failed: halt.failed };
}
