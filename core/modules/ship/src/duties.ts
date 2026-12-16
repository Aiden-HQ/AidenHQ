// Ship's duties on its tick, all in code (no agent run, no review), each a Ship call through the code host's gated writes:
//   quiet    a person's PR waiting on its author (a draft, or red checks, requested changes or a conflict, and no review asked
//            of anyone), quiet for the repo's quiet_pr_days (a draft twice as long), gets one nudge in fixed words naming the
//            date it closes; past that date (a later setting never moves it), it is closed, bound to the head the reminder was
//            given at, the author's last activity and the reminder being on the PR; the closing words follow the close's
//            delivered outcome (work.ts `onOutcome`). Author activity or new commits start the quiet spell over; a close that never
//            landed sends the reminder again.
//   sweep    once a day, the merged or closed PRs' head branches of the repos Ship works, each deleted at its tip.
//   due      the PRs whose `due` row says now (every round sets it from what it waits on; an event or an intent in `pending` makes
//            it now), each in its own transaction (work.ts `workPr`): one that fails backs off alone.
// Every read stops at the call's room (the SDK's `passRead`); the calls a pass returns are filed after it answers.
import type { HostApi } from "@aidenhq/core-sdk";
import { backoff, deliverOnce, isPassCut, PASS_RESERVE_MS, PassCut, passRead, passRoom, retryAtOf, z } from "@aidenhq/core-sdk";
import { CLOSE, DELETE_BRANCH, NOTE, readFacts, sweepPage } from "./codehost.ts";
import { call, QUIET_MARKER, storedEffects, type Effect, type Query } from "./intake.ts";
import type { Cfg } from "./settings.ts";
import { quietCloseRef, workPr } from "./work.ts";

const DAILY = "20 hours";
const DUE_PER_PASS = 20;
/** A pass stops taking PRs past this many effects: with a round's few dozen at most and the daily duties' pages, a reply stays within the kernel's 500. */
const EFFECTS_PER_PASS = 150;
const QUIET_PER_TICK = 100;
const SWEEP_PER_TICK = 100;
/** A reminder counts once GitHub holds it within this long of Ship asking for it (the wait runs from the ask). */
const REMINDER_LAG_MS = 3_600_000;
const DAILY_MS = 20 * 3_600_000;
/** A failed round (or one whose call died with it) waits a minute, doubling to an hour. */
const RETRY = { firstMs: 60_000, maxMs: 3_600_000 };
/** A round or duty the pass ran out of room for goes again at once, then waits two seconds, doubling to a minute. */
const DEFER = { firstMs: 1_000, maxMs: 60_000 };
const deferMs = (cuts: number) => (cuts <= 1 ? 0 : backoff(cuts - 1, DEFER));
const nudgeWords = (days: number, closeIn: number, author: string) => `This pull request has been quiet for ${days} days. It will be closed in ${closeIn} more days unless there is new activity from @${author}.`;

/** A transaction in the work pass: its body commits only when it finishes with room left. If the room runs out while a read is
 *  in flight, the pass stops waiting and the transaction rolls back rather than committing work the pass gave up on. */
export async function passTx<T>(ctx: HostApi, what: string, run: (q: Query) => Promise<T>, o: { reserve?: number } = {}): Promise<T> {
  // The host reads inside a transaction cut themselves at PASS_RESERVE_MS; this timer is the backstop for a slow database
  // statement, leaving enough of the call to record the deferral and answer.
  const room = ctx.call.deadline() - Date.now() - (o.reserve ?? 3_000);
  if (room <= 0) throw new PassCut(what);
  let cut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tx = ctx.db.tx(async ({ query }) => {
    const out = await run(query);
    if (cut) throw new PassCut(what);
    return out;
  });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cut = true;
      reject(new PassCut(what));
    }, room);
  });
  try {
    return await Promise.race([tx, timeout]);
  } catch (err) {
    if (isPassCut(err)) void tx.catch(() => undefined);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** The pass's own state: `at` when a read met a budget GitHub said is used up (its reset, epoch ms), so the rest of the tick waits for
 *  the next one; `stopped` when a phase ran out of room and left the rest to the next pass; `until` the end of this duty's share of
 *  the pass (epoch ms), so a backlog in one leaves the next its turn; `used` the effects earlier events of the same delivery already
 *  return (the reply's cap is the delivery's); `more` when it left work for the next pass at once, unless `failed`. */
type Halt = { at?: number; stopped?: boolean; until?: number | undefined; used: number; more: boolean; failed: boolean };

/** Whether this duty's share of the pass has room for another item. */
const inShare = (ctx: HostApi, halt: Halt) => !halt.stopped && passRoom(ctx) && (halt.until === undefined || Date.now() < halt.until);

/** One item's part of the tick: a vendor read that fails is logged and that item skipped, never the tick (the next one tries again).
 *  A read refused until a reset ends the loop. A read the pass cannot finish is a deferral, never a failure. */
async function each<T>(ctx: HostApi, what: string, items: T[], fn: (item: T) => Promise<Effect[]>, halt: Halt): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const item of items) {
    if (!inShare(ctx, halt)) {
      halt.stopped = true;
      break;
    }
    try {
      out.push(...(await fn(item)));
    } catch (err) {
      if (isPassCut(err)) {
        halt.stopped = true;
        break;
      }
      // A budget GitHub said is used up refuses every read until its reset: the rest of the tick would only meet it again.
      const at = retryAtOf(err);
      if (at !== undefined) {
        halt.at = at;
        halt.stopped = true;
        break;
      }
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
/** A duty that stopped partway is due next pass; one repeatedly cut waits out the same backoff as a deferred PR, never a hot loop. */
async function deferDuty(q: Query, name: string, o: { backoff: boolean }): Promise<void> {
  if (!o.backoff) {
    await q("update duties set wait_until = now() where name = $1", [name]);
    return;
  }
  const { rows } = await q("update duties set deferrals = deferrals + 1 where name = $1 returning deferrals", [name]);
  await q("update duties set wait_until = now() + $2 * interval '1 millisecond' where name = $1", [name, deferMs(Number(rows[0]?.deferrals ?? 1))]);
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
  const out = await each(ctx, "quiet PR", rows.map((r) => Watched.parse(r)), async (w) => {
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
      if (left < 1 || !inShare(ctx, halt)) {
        resume = { repo, page: after };
        stopped = true;
        break;
      }
      const before = after;
      let page: Awaited<ReturnType<typeof sweepPage>>;
      try {
        page = await sweepPage(ctx, repo, after);
      } catch (err) {
        // The page did not come back inside the pass: the cursor stays before it, so the next pass reads it whole.
        const at = retryAtOf(err);
        if (isPassCut(err) || at !== undefined) {
          // GitHub's budget used up until a reset refuses every repository: the rest of the tick waits for it.
          if (at !== undefined) halt.at = at;
          resume = { repo, page: before };
          stopped = true;
          break;
        }
        // One repository that fails (gone, no access, a hiccup) is skipped, never the sweep or the tick's other effects; the next
        // daily sweep reads it again.
        console.error(`ship: the branch sweep skipped ${repo}: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
        break;
      }
      const fit = Math.min(page.branches.length, left);
      for (const b of page.branches.slice(0, fit)) out.push(call(position, DELETE_BRANCH, { repo, branch: b.branch, tip: b.tip, pr: b.pr }));
      left -= fit;
      if (page.branches.length > fit) {
        // A page only partly taken is read again next pass (deleting a branch again is harmless): its cursor would lose the rest.
        resume = { repo, page: before };
        stopped = true;
        break;
      }
      after = page.next;
      if (after === undefined) break;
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

/** The PRs a work pass has something to do for now: the one predicate the pass selects by (`duePrs`) and `wake` asks, so an event
 *  never wakes a pass that would find nothing. A PR whose round a pass claimed waits the claim out (its call died with it). */
export const DUE_PRS = `(
  select d.repo, d.number, d.next_at, d.tries from due d where d.next_at <= now() and (d.claimed_until is null or d.claimed_until <= now())
    and (exists (select 1 from pending p where p.repo = d.repo and p.number = d.number)
      or exists (select 1 from adoptions a where a.repo = d.repo and a.number = d.number and a.state <> 'closed'))
) d`;

/**
 * The work pass's PRs: those due a round or with intents waiting, longest due first, a page a pass. Each is claimed (a try, and a
 * wait should its call die with it), then worked in its own transaction, its effects kept under its own key (`<pass>|<repo>#<n>`) so
 * a pass tried again returns them and works the rest. A success clears the tries. One that fails is rolled back alone and backs off
 * (doubling to an hour, or to the reset GitHub named), its intents with it; one the pass ran out of room for goes again at once,
 * then backs off in seconds, and is no failure.
 */
async function duePrs(ctx: HostApi, position: string, halt: Halt, cfg: Cfg): Promise<Effect[]> {
  const out: Effect[] = [];
  // A small deferral write after a cut: it stands aside, leaving `more` for the continuation, rather than failing the pass.
  const write = async (what: string, run: (q: Query) => Promise<unknown>): Promise<boolean> => {
    try {
      await passTx(ctx, what, run, { reserve: 1_000 });
      return true;
    } catch (err) {
      if (isPassCut(err)) return false;
      throw err;
    }
  };
  // Only the PRs' own receipts (`<pass>|<repo>#<n>`): a daily duty's is returned by its own `deliverOnce`.
  let prior: Record<string, unknown>[];
  let rows: Record<string, unknown>[];
  try {
    prior = (await passRead(ctx, "reading ship's pass receipts", () => ctx.db.query("select position, effects from deliveries where position like $1 order by position", [`${position}|%#%`]))).rows;
    ({ rows } = await passRead(ctx, "reading due pull requests", () => ctx.db.query(`select repo, number, tries from ${DUE_PRS} order by next_at, repo, number limit ${DUE_PER_PASS}`)));
  } catch (err) {
    if (isPassCut(err)) {
      halt.more = true;
      halt.stopped = true;
      return out;
    }
    throw err;
  }
  const done = new Set(prior.map((r) => String(r.position)));
  for (const r of prior) out.push(...storedEffects(r.effects));
  if (rows.length === DUE_PER_PASS) halt.more = true;
  for (const r of rows) {
    const pr = { repo: String(r.repo), number: Number(r.number) };
    const key = `${position}|${pr.repo}#${pr.number}`;
    if (done.has(key)) continue;
    if (!passRoom(ctx) || halt.used + out.length >= EFFECTS_PER_PASS) {
      halt.more = true;
      halt.stopped = true;
      break;
    }
    const where = [pr.repo, pr.number];
    try {
      const claimed = await passTx(ctx, `claiming ${pr.repo}#${pr.number}`, (q) => q(
        "update due set tries = tries + 1, claimed_until = now() + $3 * interval '1 millisecond' where repo = $1 and number = $2 and (claimed_until is null or claimed_until <= now()) returning tries",
        [...where, backoff(Number(r.tries ?? 0), RETRY)],
      ));
      if (!claimed.rowCount) continue;
      const effects = await passTx(ctx, `rounding ${pr.repo}#${pr.number}`, (q) => deliverOnce(q, key, storedEffects, async () => {
        const effects = await workPr(q, ctx, position, pr, cfg, ctx.db.query);
        await q("update due set tries = 0, cuts = 0, claimed_until = null, err = null where repo = $1 and number = $2", where);
        return effects;
      }));
      out.push(...effects);
    } catch (err) {
      // A read the pass could not finish is no failure: the PR goes again at once (an ordinary wait may be hours away), then backs off
      // in seconds, so its work cannot ask for a pass forever.
      if (isPassCut(err)) {
        await write(`deferring ${pr.repo}#${pr.number}`, async (q) => {
          const { rows: cut } = await q("update due set tries = greatest(tries - 1, 0), cuts = cuts + 1, claimed_until = null where repo = $1 and number = $2 returning cuts", where);
          await q("update due set next_at = now() + $3 * interval '1 millisecond' where repo = $1 and number = $2", [...where, deferMs(Number(cut[0]?.cuts ?? 1))]);
        });
        halt.more = true;
        halt.stopped = true;
        break;
      }
      // GitHub's budget is used up until a known reset: the PR waits for it, as does the rest of the pass. No failure of the round's.
      const at = retryAtOf(err);
      if (at !== undefined) {
        // Kept as a deferral (cuts), so an event or snapshot before the reset leaves the wait as it is.
        if (!(await write(`deferring ${pr.repo}#${pr.number}`, (q) => q("update due set tries = greatest(tries - 1, 0), cuts = greatest(cuts, 1), claimed_until = null, next_at = now() + $3 * interval '1 millisecond' where repo = $1 and number = $2", [...where, Math.max(0, at - Date.now())])))) halt.more = true;
        halt.at = at;
        break;
      }
      const words = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      if (
        !(await write(`backing off ${pr.repo}#${pr.number}`, async (q) => {
          const { rows: tried } = await q("update due set claimed_until = null, err = $3 where repo = $1 and number = $2 returning tries", [...where, words]);
          await q("update due set next_at = now() + $3 * interval '1 millisecond' where repo = $1 and number = $2", [...where, backoff(Math.max(0, Number(tried[0]?.tries ?? 1) - 1), RETRY)]);
        }))
      ) {
        halt.more = true;
        halt.stopped = true;
        break;
      }
      halt.failed = true;
      console.error(`ship: the round of ${pr.repo}#${pr.number} failed and backs off: ${words}`);
    }
  }
  return out;
}

/** While Ship is paused, the PR intents that are not an adoption or hand-off: stops, drafts, closes and their watch still land. */
async function drainPaused(ctx: HostApi, position: string, cfg: Cfg, halt: Halt): Promise<Effect[]> {
  const out: Effect[] = [];
  let rows: Record<string, unknown>[];
  try {
    rows = (
      await passRead(ctx, "reading paused ship intents", () =>
        ctx.db.query(
          `select distinct p.repo, p.number from pending p where not p.held
             and not exists (select 1 from pending h where h.repo = p.repo and h.number = p.number and h.held)
           order by p.repo, p.number`,
        ),
      )
    ).rows;
  } catch (err) {
    if (isPassCut(err)) {
      halt.more = true;
      return out;
    }
    throw err;
  }
  for (const r of rows) {
    if (!passRoom(ctx) || out.length >= EFFECTS_PER_PASS) {
      halt.more = true;
      break;
    }
    const pr = { repo: String(r.repo), number: Number(r.number) };
    try {
      out.push(...(await passTx(ctx, `paused ${pr.repo}#${pr.number}`, (q) => deliverOnce(q, `${position}|${pr.repo}#${pr.number}`, storedEffects, () => workPr(q, ctx, position, pr, cfg, ctx.db.query)))));
    } catch (err) {
      if (isPassCut(err)) {
        halt.more = true;
        break;
      }
      throw err;
    }
  }
  return out;
}

/** The tick's handler, and `ship.due`'s (`asked`: the event handlers' ask, which runs no daily duty); nothing runs while Ship
 *  is paused. Its effects stay within a subscriber reply's 500 (a daily duty pages: what it leaves is due on the next tick). */
export async function onTick(ctx: HostApi, raw: unknown, cfg: Cfg, asked = false, used = 0): Promise<{ effects: Effect[]; more: boolean; failed: boolean }> {
  const position = z.object({ position: z.string() }).loose().parse(raw).position;
  // Paused, no round and no duty runs: the pass only lands the state changes a stop, draft or close still makes, while an
  // opening or hand-off stays queued for the resume.
  if (cfg.paused) {
    const paused: Halt = { used, more: false, failed: false };
    return { effects: await drainPaused(ctx, position, cfg, paused), more: paused.more, failed: paused.failed };
  }
  const halt: Halt = { used, more: false, failed: false };
  const out = await duePrs(ctx, position, halt, cfg);
  if (asked) return { effects: out, more: halt.more, failed: halt.failed };
  const duties = [["quiet", quiet], ["sweep", sweep]] as const;
  for (const [i, [name, duty]] of duties.entries()) {
    // A duty this pass already ran (a retried pass) returns what it owed whatever is left now.
    let ran: boolean;
    try {
      ran = (await passRead(ctx, `checking whether ship's ${name} duty ran`, () => ctx.db.query("select 1 from deliveries where position = $1", [`${position}|${name}`]))).rows.length > 0;
    } catch (err) {
      if (isPassCut(err)) {
        halt.more = true;
        break;
      }
      throw err;
    }
    halt.stopped = false;
    // A daily duty does not start with GitHub's budget used up (its reads would all be refused; one stopped partway is claimed again
    // by the next tick), a full reply of its own (the delivery's earlier events don't count: the duties' pages are bounded and
    // the tick is their only runner), or no room left.
    if (!ran && (halt.at !== undefined || out.length >= EFFECTS_PER_PASS || !passRoom(ctx))) {
      if (halt.at === undefined) halt.more = true;
      continue;
    }
    // Each duty gets its share of the room left, so a long quiet scan leaves the branch sweep its turn.
    halt.until = Date.now() + (ctx.call.deadline() - PASS_RESERVE_MS - Date.now()) / (duties.length - i);
    try {
      out.push(...(await passTx(ctx, `running ship's ${name} duty`, (q) => deliverOnce(q, `${position}|${name}`, storedEffects, async () => {
        if (!(await due(q, name))) return [];
        const mine = await duty(q, ctx, position, cfg, halt);
        if (halt.at !== undefined) await deferDuty(q, name, { backoff: false });
        return mine;
      }))));
    } catch (err) {
      if (!isPassCut(err)) throw err;
      try {
        await passTx(ctx, `deferring ship's ${name} duty`, (q) => deferDuty(q, name, { backoff: true }), { reserve: 1_000 });
      } catch (deferErr) {
        if (!isPassCut(deferErr)) throw deferErr;
      }
      halt.more = true;
      halt.stopped = true;
      break;
    }
    halt.until = undefined;
  }
  return { effects: out, more: halt.more, failed: halt.failed };
}
