// Ship's duties on its tick, all in code (no agent run, no review), each a Ship call through the code host's gated writes:
//   quiet    a person's PR waiting on its author (a draft, or red checks, requested changes or a conflict, and no review asked
//            of anyone), quiet for the repo's quiet_pr_days (a draft twice as long), gets one nudge in fixed words naming the
//            date it closes; past that date (a later setting never moves it), it is closed, bound to the head the reminder was
//            given at, the author's last activity and the reminder being on the PR; the closing words follow the confirmed
//            close (subscriber.ts). Author activity or new commits start the quiet spell over; a close that never landed sends
//            the reminder again.
//   sweep    once a day, the merged or closed PRs' head branches of the repos Ship works, each deleted at its tip.
//   due      the PRs whose next round is due (`adoptions.next_at`, which every round sets from what it waits on) or that have
//            intents waiting (`pending`), each in its own transaction (subscriber.ts `workPr`): one that fails backs off alone.
import type { HostApi } from "@aidenhq/core-sdk";
import { deliverOnce, retryAtOf, z } from "@aidenhq/core-sdk";
import { CLOSE, DELETE_BRANCH, NOTE, readFacts, sweepPage } from "./codehost.ts";
import { health, passKey } from "./health.ts";
import { effective } from "./settings.ts";
import { call, pass, QUIET_MARKER, roomFor, storedEffects, workPr, type Cfg, type Effect, type Query } from "./subscriber.ts";

const DAILY = "20 hours";
const DUE_PER_PASS = 20;
/** A pass stops taking PRs past this many effects: with a round's few dozen at most and the daily duties' pages, a reply stays within the kernel's 500. */
const EFFECTS_PER_PASS = 150;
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

/** The pass's own state: `at` when a read met a budget GitHub said is used up (its reset, epoch ms), so the rest of the tick waits for the next one; `calls` the call effects it returns so far, whose inline filing shares the handler's deadline; `stopped` when a phase ran out of room and left the rest to the next pass; `left` one duty's share of the calls still to return, so a backlog in one does not starve the next. */
type Halt = { at?: number; calls: number; stopped?: boolean; left?: number | undefined };

/** The call effects a pass has gathered so far: their inline filing shares the handler's deadline. */
const callEffects = (effects: Effect[]) => effects.reduce((n, e) => n + (e.kind === "call" ? 1 : 0), 0);
/** How many more returned call effects fit before the deadline's reserve. */
const roomCalls = (ctx: HostApi, calls: number) => Math.floor((ctx.call.deadline() - Date.now() - TAIL_RESERVE_MS) / EFFECT_RESERVE_MS) - calls;
/** Whether this call has room for one more returned call effect after the reads a phase has done. */
const roomForCalls = (ctx: HostApi, calls: number) => roomCalls(ctx, calls) > 0;
/** One duty's share of that room: a duty with a long backlog leaves the duties after it a turn. */
const shareOfRoom = (ctx: HostApi, calls: number, duties: number) => Math.floor(Math.max(0, roomCalls(ctx, calls)) / Math.max(1, duties));

/** One item's part of the tick: a vendor read that fails is logged and that item skipped, never the tick (the next one tries again). A read refused until a reset ends the loop: `undo` gets the items it never reached. */
async function each<T>(ctx: HostApi, what: string, items: T[], fn: (item: T, halt: Halt) => Promise<Effect[]>, halt: Halt, undo?: (unreached: T[]) => Promise<void>): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const [i, item] of items.entries()) {
    // This item's calls, with what the pass already returns, must still file before the deadline, within this duty's share.
    if (halt.stopped || (halt.left !== undefined && halt.left <= 0) || !roomForCalls(ctx, halt.calls)) {
      halt.stopped = true;
      break;
    }
    try {
      const got = await fn(item, halt);
      out.push(...got);
      const calls = callEffects(got);
      halt.calls += calls;
      if (halt.left !== undefined) halt.left -= calls;
      // Outside the duty's transaction: Ship's own bookkeeping never aborts the work it follows.
      await health.passed(ctx.db, `${what} ${passKey(item)}`).catch(() => undefined);
    } catch (err) {
      // A budget GitHub said is used up refuses every read until its reset: the rest of the tick would only meet it again.
      const at = retryAtOf(err);
      if (at !== undefined) {
        halt.at = at;
        await undo?.(items.slice(i));
        break;
      }
      await health.failed(ctx.db, `${what} ${passKey(item)}`, err).catch(() => undefined);
      console.error(`ship: the tick skipped ${what} ${JSON.stringify(item)}: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
    }
  }
  return out;
}

/** Whether a daily duty is due, claiming it when it is. */
async function due(q: Query, name: string): Promise<boolean> {
  return (await q(`insert into duties (name, at) values ($1, now()) on conflict (name) do update set at = now() where duties.at < now() - interval '${DAILY}' returning name`, [name])).rowCount > 0;
}
/** A duty that stopped at its page is due again on the next tick. */
const release = (q: Query, name: string) => q("delete from duties where name = $1", [name]);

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
  const out = await each(ctx, "quiet PR", rows.map((r) => Watched.parse(r)), async (w) => {
    const out: Effect[] = [];
    const where = [w.repo, w.number];
    // Every row the scan reaches moves to the back of the next scan, so one this pass could not act on (or only read) never starves the rest.
    await q("update watched set checked_at = now() where repo = $1 and number = $2", where);
    const days = effective(cfg.raw, w.repo, cfg.fleet);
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
    const f = await readFacts(ctx, w.repo, w.number);
    // A closed PR, or a fleet task's or an app publication's (a watch the feed's baseline snapshot started), is not watched.
    if (f.state !== "open" || f.task !== null || f.published) {
      await q("delete from watched where repo = $1 and number = $2", where);
      return out;
    }
    // A PR waiting on a reviewer, or a ready one with nothing left to its author, is the maintainers' to move: no nudge, no close.
    // A red list that could not be read whole may hide the green re-run that judges the head: it is never the author's work to nudge or close.
    if (f.reviewRequested || !(f.draft || (f.checks.state === "red" && f.checks.complete) || f.changesRequested || f.dirty)) return out;
    if (remind) {
      out.push(call(position, NOTE, { ...pr, marker: QUIET_MARKER, body: nudgeWords(Math.floor(w.quiet_ms / 86_400_000), days.quiet_pr_days * (w.draft ? 2 : 1), w.author) }));
      await q("update watched set nudged_at = now(), nudge_head = $3, close_by = now() + $4 * interval '1 millisecond' where repo = $1 and number = $2", [...where, f.head, window]);
    } else if (f.head !== w.nudge_head) {
      // New commits since the reminder: the PR is active, and its quiet spell starts over.
      await q("update watched set activity = now(), nudged_at = null, nudge_head = null, close_by = null where repo = $1 and number = $2", where);
    } else {
      // The row stays until the code host confirms the close (then its closing note is posted). The close is bound to the
      // head the reminder was given at, the author's quiet spell, and the reminder itself being on the PR in time.
      await q("update watched set closing_at = now() where repo = $1 and number = $2", where);
      const by = new Date(Date.parse(w.nudged_at ?? "") + REMINDER_LAG_MS).toISOString();
      out.push(call(position, CLOSE, { ...pr, head: w.nudge_head, quiet_since: new Date(w.activity).toISOString(), reminded: { marker: QUIET_MARKER, by } }));
    }
    if (out.length && ++count >= QUIET_PER_TICK) full = true;
    return out;
  }, halt);
  if (full || halt.stopped) {
    pass.more = true;
    await release(q, "quiet");
  }
  return out;
}

async function sweep(q: Query, ctx: HostApi, position: string, cfg: Cfg, halt: Halt): Promise<Effect[]> {
  // The repos Ship works: its own entries and every repo it has adopted a PR on (the fleet's `org/*` names no list).
  const listed = z.object({ repos: z.record(z.string(), z.unknown()).optional() }).loose().catch({}).parse(cfg.raw).repos ?? {};
  const adopted = (await q("select distinct repo from adoptions")).rows.map((r) => String(r.repo));
  const repos = [...new Set([...Object.keys(listed), ...adopted].map((r) => r.toLowerCase()))].filter((r) => effective(cfg.raw, r, cfg.fleet)?.enabled).sort();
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
      // A page is read only when its calls fit this duty's share of the pass and the day's sweep cap.
      if (halt.stopped || (halt.left !== undefined && halt.left <= 0) || !roomForCalls(ctx, halt.calls) || left <= 0) {
        resume = { repo, page: after };
        stopped = true;
        break;
      }
      const before = after;
      const page = await sweepPage(ctx, repo, after);
      // A slow read can use the rest of the room: nothing is taken from a page the pass can no longer afford.
      const fit = Math.max(0, Math.min(left, halt.left ?? Infinity, roomCalls(ctx, halt.calls)));
      if (page.branches.length > fit) {
        // A page only partly taken is read again next pass (deleting a branch again is harmless): its cursor would lose the rest.
        for (const b of page.branches.slice(0, fit)) out.push(call(position, DELETE_BRANCH, { repo, branch: b.branch, tip: b.tip }));
        halt.calls += fit;
        left -= fit;
        if (halt.left !== undefined) halt.left -= fit;
        resume = { repo, page: before };
        stopped = true;
        break;
      }
      for (const b of page.branches) out.push(call(position, DELETE_BRANCH, { repo, branch: b.branch, tip: b.tip }));
      halt.calls += page.branches.length;
      left -= page.branches.length;
      if (halt.left !== undefined) halt.left -= page.branches.length;
      after = page.next;
      if (after === undefined) break;
    }
    const next = repos[i + 1];
    if (!stopped && next !== undefined && (left <= 0 || (halt.left !== undefined && halt.left <= 0) || !roomForCalls(ctx, halt.calls))) {
      resume = { repo: next };
      stopped = true;
    }
  }
  if (resume !== undefined) await reached(resume.repo, resume.page);
  else await q("delete from sweep_cursor");
  if (stopped) {
    pass.more = true;
    await release(q, "sweep");
  }
  return out;
}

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
  halt.calls = callEffects(out);
  const { rows } = await ctx.db.query(
    `select repo, number from (
       select repo, number, ready_at as due from pending p where ready_at <= now()
         -- A PR backing off after a failure waits whole: an intent recorded since does not cut its backoff short.
         and not exists (select 1 from pending o where o.repo = p.repo and o.number = p.number and o.tries > 0 and o.ready_at > now())
         and not exists (select 1 from adoptions a where a.repo = p.repo and a.number = p.number and a.fails > 0 and a.next_at > now())
       union all
       select repo, number, next_at from adoptions a where state <> 'closed' and next_at <= now()
         and not exists (select 1 from pending p where p.repo = a.repo and p.number = a.number and p.ready_at > now())
     ) d where not exists (select 1 from round_claims c where c.repo = d.repo and c.number = d.number and c.until > now())
     group by repo, number order by min(due), repo, number limit ${DUE_PER_PASS}`,
  );
  if (rows.length === DUE_PER_PASS) pass.more = true;
  for (const r of rows) {
    const pr = { repo: String(r.repo), number: Number(r.number) };
    const key = `${position}|${pr.repo}#${pr.number}`;
    if (done.has(key)) continue;
    if (!roomFor(ctx) || out.length >= EFFECTS_PER_PASS || !roomForCalls(ctx, halt.calls)) {
      pass.more = true;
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
        const got = await deliverOnce(q, key, storedEffects, () => workPr(q, ctx, position, pr, cfg));
        await q("delete from round_claims where repo = $1 and number = $2", where);
        if (fate.now === "left") throw new Error("the round was left behind");
        fate.now = "committing";
        return got;
      });
      let got = await within(round, ctx.call.deadline() - TAIL_RESERVE_MS);
      // Already committing: its answer is moments away, and it is this pass's.
      if (got === undefined && fate.now === "committing") got = await round;
      if (got === undefined) {
        fate.now = "left";
        // Its transaction rolls back when the call ends; the claim backs it off, so the next pass starts on the PRs after it.
        round.catch(() => undefined);
        pass.more = true;
        halt.stopped = true;
        await health.failed(ctx.db, `the round of ${passKey(pr)}`, new Error("its round outlived the work pass's call and backs off")).catch(() => undefined);
        console.error(`ship: the round of ${passKey(pr)} outlived the work pass's call and backs off`);
        break;
      }
      out.push(...got);
      halt.calls += callEffects(got);
      await health.passed(ctx.db, `the round of ${passKey(pr)}`).catch(() => undefined);
    } catch (err) {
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
      pass.failed = true;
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
 *  is paused. Its effects stay within a subscriber reply's 500 (a daily duty pages: what it leaves is due on the next tick). */
export async function onTick(ctx: HostApi, raw: unknown, cfg: Cfg, asked = false): Promise<Effect[]> {
  const position = z.object({ position: z.string() }).loose().parse(raw).position;
  // Paused, nothing runs and the intents wait (an opening or a hand-off adopts once Ship resumes, as it would have).
  if (cfg.paused) return [];
  const halt: Halt = { calls: 0 };
  const out = await duePrs(ctx, position, cfg, halt);
  if (asked) return out;
  const duties = [["quiet", quiet], ["sweep", sweep]] as const;
  for (const [i, [name, duty]] of duties.entries()) {
    // With GitHub's budget used up, a daily duty is not claimed (its reads would all be refused); one it stopped partway is claimed again by the next tick.
    // So does one the PRs' rounds left too little of the reply for.
    // A duty this pass already ran (a retried pass) returns what it owed whatever is left now.
    const ran = (await ctx.db.query("select 1 from deliveries where position = $1", [`${position}|${name}`])).rows.length > 0;
    // Each duty is offered its own share of the calls the pass can still file: one that stops partway leaves the ones after it
    // their turn, so a long quiet scan no longer skips the branch sweep (and a short sweep no longer starves the quiet duty).
    const share = ran ? undefined : shareOfRoom(ctx, halt.calls, duties.length - i);
    halt.stopped = false;
    // A daily duty does not start with GitHub's budget used up, a full reply, or less than one call's room left.
    if (!ran && (halt.at !== undefined || out.length >= EFFECTS_PER_PASS || share === 0)) {
      if (halt.at === undefined) pass.more = true;
      continue;
    }
    halt.left = share;
    const owed = await ctx.db.tx(({ query: q }) => deliverOnce(q, `${position}|${name}`, storedEffects, async () => {
      if (!(await due(q, name))) return [];
      const mine = await duty(q, ctx, position, cfg, halt);
      if (halt.at !== undefined) await release(q, name);
      return mine;
    }));
    out.push(...owed);
    halt.left = undefined;
    // A retried pass returns a stored duty's effects without running it: those calls count against what is left now.
    if (ran) halt.calls += callEffects(owed);
  }
  return out;
}
