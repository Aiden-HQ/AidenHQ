// Ship's duties on its tick, all in code (no agent run, no review), each a Ship call through the code host's gated writes:
//   quiet    a person's PR waiting on its author (a draft, or red checks, requested changes or a conflict, and no review asked
//            of anyone), quiet for the repo's quiet_pr_days (a draft twice as long), gets one nudge in fixed words naming the
//            date it closes; past that date (a later setting never moves it), it is closed, bound to the head the reminder was
//            given at, the author's last activity and the reminder being on the PR; the closing words follow the confirmed
//            close (subscriber.ts). Author activity or new commits start the quiet spell over; a close that never landed sends
//            the reminder again.
//   sweep    once a day, the merged or closed PRs' head branches of the repos Ship works, each deleted at its tip.
//   waiting  PRs whose next step waits on time, not an event: a merge asked long enough ago to ask again, a re-run past its
//            grace, a repair still under way past its five minutes (it holds), a PR not rounded for a while (checks pending
//            long enough are looked at for wedged jobs).
import type { HostApi } from "@aidenhq/core-sdk";
import { retryAtOf, z } from "@aidenhq/core-sdk";
import { CLOSE, DELETE_BRANCH, NOTE, readFacts, sweepPage } from "./codehost.ts";
import { health, passKey } from "./health.ts";
import { REFUSES } from "./round.ts";
import { effective } from "./settings.ts";
import { again, call, drainPending, MERGE_WAIT, pass, PUT_OFF, QUIET_MARKER, type Cfg, type Effect, type Query } from "./subscriber.ts";

const DAILY = "20 hours";
const WAITING_PER_TICK = 20;
const QUIET_PER_TICK = 100;
const SWEEP_PER_TICK = 100;
/** A reminder counts once GitHub holds it within this long of Ship asking for it (the wait runs from the ask). */
const REMINDER_LAG_MS = 3_600_000;
/** A held code-host refusal is rechecked this often: its rules change with no event of its own (a person lifts a rule). */
const REFUSAL_RECHECK = "30 minutes";
const DAILY_MS = 20 * 3_600_000;
const nudgeWords = (days: number, closeIn: number, author: string) => `This pull request has been quiet for ${days} days. It will be closed in ${closeIn} more days unless there is new activity from @${author}.`;

/** Set when a read met a budget GitHub said is used up (its reset, epoch ms): the rest of the tick waits for the next one. */
type Halt = { at?: number };

/** One item's part of the tick: a vendor read that fails is logged and that item skipped, never the tick (the next one tries again). A read refused until a reset ends the loop: `undo` gets the items it never reached. */
async function each<T>(db: Pick<HostApi["db"], "query">, what: string, items: T[], fn: (item: T) => Promise<Effect[]>, halt: Halt, undo?: (unreached: T[]) => Promise<void>): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const [i, item] of items.entries()) {
    try {
      out.push(...(await fn(item)));
      // Outside the duty's transaction: Ship's own bookkeeping never aborts the work it follows.
      await health.passed(db, `${what} ${passKey(item)}`).catch(() => undefined);
    } catch (err) {
      // A budget GitHub said is used up refuses every read until its reset: the rest of the tick would only meet it again.
      const at = retryAtOf(err);
      if (at !== undefined) {
        halt.at = at;
        await undo?.(items.slice(i));
        break;
      }
      await health.failed(db, `${what} ${passKey(item)}`, err).catch(() => undefined);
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
     from watched order by activity`,
  );
  let full = false;
  let count = 0;
  const out = await each(ctx.db, "quiet PR", rows.map((r) => Watched.parse(r)), async (w) => {
    const out: Effect[] = [];
    const days = effective(cfg.raw, w.repo, cfg.fleet);
    if (!days?.enabled || days.quiet_pr_days === null) return out;
    const window = days.quiet_pr_days * 86_400_000 * (w.draft ? 2 : 1);
    const pr = { repo: w.repo, number: w.number };
    const where = [w.repo, w.number];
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
    // A closed PR, or a fleet task's or an app publication's (a watch the resync's baseline started), is not watched.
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
  if (full) await release(q, "quiet");
  return out;
}

async function sweep(q: Query, ctx: HostApi, position: string, cfg: Cfg, halt: Halt): Promise<Effect[]> {
  // The repos Ship works: its own entries and every repo it has adopted a PR on (the fleet's `org/*` names no list).
  const listed = z.object({ repos: z.record(z.string(), z.unknown()).optional() }).loose().catch({}).parse(cfg.raw).repos ?? {};
  const adopted = (await q("select distinct repo from adoptions")).rows.map((r) => String(r.repo));
  const repos = [...new Set([...Object.keys(listed), ...adopted].map((r) => r.toLowerCase()))].filter((r) => effective(cfg.raw, r, cfg.fleet)?.enabled).sort();
  let left = SWEEP_PER_TICK;
  const out = await each(ctx.db, "the branch sweep of", repos, async (repo) => {
    const out: Effect[] = [];
    let after: string | undefined;
    do {
      const page = await sweepPage(ctx, repo, after);
      for (const b of page.branches) if (out.length < left) out.push(call(position, DELETE_BRANCH, { repo, branch: b.branch, tip: b.tip }));
      after = page.next;
    } while (after && out.length < left);
    left -= out.length;
    return out;
  }, halt);
  if (left <= 0) await release(q, "sweep");
  return out;
}

async function waiting(q: Query, ctx: HostApi, position: string, cfg: Cfg, halt: Halt): Promise<Effect[]> {
  // Only repos Ship works now, so a disabled repo's PRs never hold the page; each PR picked moves to the back, so one whose
  // round fails or waits on something else never starves the rest.
  const repos = (await q(`select distinct repo from adoptions where state = 'active' or (state = 'held' and held_for = 'repair') or (state <> 'closed' and rounded_at = ${PUT_OFF}) or (state = 'held' and held_kind = 'stall' and held_why like $1)`, [`${REFUSES}%`])).rows.map((r) => String(r.repo)).filter((r) => effective(cfg.raw, r, cfg.fleet)?.enabled);
  if (!repos.length) return [];
  const { rows } = await q(
    `update adoptions a set rounded_at = now() from (
       select a.repo, a.number, a.rounded_at as prior from adoptions a where a.repo = any($1)
         -- A PR with events still pending is rounded once they have landed (a hand-back among them must come first).
         and not exists (select 1 from pending p where p.repo = a.repo and p.number = a.number)
         and (a.state = 'active' or (a.state = 'held' and a.held_for = 'repair') or (a.state = 'held' and a.held_kind = 'stall' and a.held_why like $2 and (a.rounded_at is null or a.rounded_at < now() - interval '${REFUSAL_RECHECK}')) or (a.state <> 'closed' and a.rounded_at = ${PUT_OFF}))
         and (a.merge_asked_at < now() - interval '${MERGE_WAIT}' or a.rounded_at is null or a.rounded_at < now() - interval '30 minutes'
              or exists (select 1 from asks k where k.repo = a.repo and k.number = a.number and k.head = a.head and k.kind = 'rerun' and k.at < now() - interval '3 minutes' and (a.rounded_at is null or a.rounded_at < k.at + interval '3 minutes'))
              or exists (select 1 from repairs p where p.repo = a.repo and p.number = a.number and p.head = a.head and p.phase in ('check', 'apply') and p.started_at < now() - interval '5 minutes'))
       order by a.rounded_at nulls first limit ${WAITING_PER_TICK}) p
     where a.repo = p.repo and a.number = p.number
     returning a.repo, a.number, p.prior`,
    [repos, `${REFUSES}%`],
  );
  // A PR the tick never reached (GitHub's budget ran out) was stamped as rounded: it is due again at once, first in line (put off, so a held one stays due).
  const unreached = async (prs: { repo: string; number: number }[]) => void (await q(`update adoptions set rounded_at = ${PUT_OFF} where (repo, number) in (select * from unnest($1::text[], $2::int[]))`, [prs.map((p) => p.repo), prs.map((p) => p.number)]));
  // In the order picked (a round can be cut short by the call's room, subscriber.ts `again`): the longest waiting first.
  rows.sort((x, y) => (x.prior === null ? -1 : y.prior === null ? 1 : new Date(String(x.prior)).getTime() - new Date(String(y.prior)).getTime()));
  const putOff = new Set(rows.filter((r) => r.prior !== null && new Date(String(r.prior)).getTime() === 0).map((r) => `${String(r.repo)}#${String(r.number)}`));
  // A full page of rounds events put off leaves more of them now: the pass asks for another (`pass.more`). Rounds due on time
  // (a merge waited on, a stale round) stay one page a tick, so a large fleet never chains passes.
  if (rows.length === WAITING_PER_TICK && putOff.size === rows.length) pass.more = true;
  return each(ctx.db, "the round of", rows.map((r) => ({ repo: String(r.repo), number: Number(r.number) })), async (pr) => {
    try {
      return await again(q, ctx, position, pr, cfg, true);
    } catch (err) {
      // A round an event put off stays due when its read fails (a held PR is rounded only while put off): the next pass tries again.
      if (putOff.has(`${pr.repo}#${pr.number}`)) await unreached([pr]);
      // A failing round asks for no pass at once: the tick tries it again.
      pass.failed = true;
      throw err;
    }
  }, halt, unreached);
}

/** The tick's handler, and `ship.due`'s (`asked`: the event handlers' ask, which runs no daily duty); nothing runs while Ship
 *  is paused. Its effects stay within a subscriber reply's 500
 *  (a daily duty pages: what it leaves is due on the next tick). */
export async function onTick(q: Query, ctx: HostApi, raw: unknown, cfg: Cfg, asked = false): Promise<Effect[]> {
  const position = z.object({ position: z.string() }).loose().parse(raw).position;
  // Paused, nothing runs and the pending events wait (an opening or a hand-off adopts once Ship resumes, as it would have).
  if (cfg.paused) return [];
  const pending = await drainPending(q, ctx, position, cfg);
  const halt: Halt = {};
  const out = [...pending, ...(await waiting(q, ctx, position, cfg, halt))];
  if (asked) return out;
  for (const [name, duty] of [["quiet", quiet], ["sweep", sweep]] as const) {
    // With GitHub's budget used up, a daily duty is not claimed (its reads would all be refused); one it stopped partway is claimed again by the next tick.
    if (halt.at !== undefined || !(await due(q, name))) continue;
    out.push(...(await duty(q, ctx, position, cfg, halt)));
    if (halt.at !== undefined) await release(q, name);
  }
  return out;
}
