// Ship's duties on its tick, all in code (no agent run, no review), each a Ship call through the code host's gated writes:
//   quiet    a person's PR quiet for the repo's quiet_pr_days (a draft twice as long) gets one nudge in fixed words; quiet as
//            long again after it, it is closed, bound to its head and the author's last activity, and the closing words follow
//            the confirmed close (subscriber.ts). Author activity clears it.
//   sweep    once a day, the merged or closed PRs' head branches of the repos Ship works, each deleted at its tip.
//   waiting  PRs whose next step waits on time, not an event: a merge asked long enough ago to ask again, a re-run past its
//            grace, a PR not rounded for a while (checks pending long enough are looked at for wedged jobs).
import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { CLOSE, DELETE_BRANCH, NOTE, readFacts, sweepPage } from "./codehost.ts";
import { effective } from "./settings.ts";
import { again, call, MERGE_WAIT, QUIET_MARKER, type Cfg, type Effect, type Query } from "./subscriber.ts";

const DAILY = "20 hours";
const WAITING_PER_TICK = 20;
const SWEEP_PER_TICK = 100;
const nudgeWords = (days: number, closeIn: number, author: string) => `This pull request has been quiet for ${days} days. It will be closed in ${closeIn} more days unless there is new activity from @${author}.`;

/** One item's part of the tick: a vendor read that fails is logged and that item skipped, never the tick (the next one tries again). */
async function each<T>(what: string, items: T[], fn: (item: T) => Promise<Effect[]>): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const item of items) {
    try {
      out.push(...(await fn(item)));
    } catch (err) {
      console.error(`ship: the tick skipped ${what} ${JSON.stringify(item)}: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
    }
  }
  return out;
}

/** Whether a daily duty is due, claiming it when it is. */
async function due(q: Query, name: string): Promise<boolean> {
  return (await q(`insert into duties (name, at) values ($1, now()) on conflict (name) do update set at = now() where duties.at < now() - interval '${DAILY}' returning name`, [name])).rowCount > 0;
}

const Watched = z.object({ repo: z.string(), number: z.number(), author: z.string(), draft: z.boolean(), activity: z.string(), quiet_ms: z.number(), nudged_ms: z.number().nullable() });

async function quiet(q: Query, ctx: HostApi, position: string, cfg: Cfg): Promise<Effect[]> {
  const { rows } = await q(
    `select repo, number, author, draft, to_json(activity) #>> '{}' as activity, (extract(epoch from now() - activity) * 1000)::float8 as quiet_ms,
       (extract(epoch from now() - nudged_at) * 1000)::float8 as nudged_ms from watched order by activity`,
  );
  return each("quiet PR", rows.map((r) => Watched.parse(r)), async (w) => {
    const out: Effect[] = [];
    const days = effective(cfg.raw, w.repo, cfg.fleet);
    if (!days?.enabled || days.quiet_pr_days === null) return out;
    const window = days.quiet_pr_days * 86_400_000 * (w.draft ? 2 : 1);
    const pr = { repo: w.repo, number: w.number };
    if (w.nudged_ms === null && w.quiet_ms >= window) {
      out.push(call(position, NOTE, { ...pr, marker: QUIET_MARKER, body: nudgeWords(Math.floor(w.quiet_ms / 86_400_000), days.quiet_pr_days * (w.draft ? 2 : 1), w.author) }));
      await q("update watched set nudged_at = now() where repo = $1 and number = $2", [w.repo, w.number]);
    } else if (w.nudged_ms !== null && w.nudged_ms >= window) {
      // The row stays until the code host confirms the close (then its closing note is posted): a refused close is tried again.
      const f = await readFacts(ctx, w.repo, w.number);
      if (f.state !== "open") await q("delete from watched where repo = $1 and number = $2", [w.repo, w.number]);
      else {
        await q("update watched set closing = true where repo = $1 and number = $2", [w.repo, w.number]);
        out.push(call(position, CLOSE, { ...pr, head: f.head, quiet_since: new Date(w.activity).toISOString() }));
      }
    }
    return out;
  });
}

async function sweep(q: Query, ctx: HostApi, position: string, cfg: Cfg): Promise<Effect[]> {
  // The repos Ship works: its own entries and every repo it has adopted a PR on (the fleet's `org/*` names no list).
  const listed = z.object({ repos: z.record(z.string(), z.unknown()).optional() }).loose().catch({}).parse(cfg.raw).repos ?? {};
  const adopted = (await q("select distinct repo from adoptions")).rows.map((r) => String(r.repo));
  const repos = [...new Set([...Object.keys(listed), ...adopted].map((r) => r.toLowerCase()))].filter((r) => effective(cfg.raw, r, cfg.fleet)?.enabled).sort();
  let left = SWEEP_PER_TICK;
  return each("the branch sweep of", repos, async (repo) => {
    const out: Effect[] = [];
    let after: string | undefined;
    do {
      const page = await sweepPage(ctx, repo, after);
      for (const b of page.branches) if (out.length < left) out.push(call(position, DELETE_BRANCH, { repo, branch: b.branch, tip: b.tip }));
      after = page.next;
    } while (after && out.length < left);
    left -= out.length;
    return out;
  });
}

async function waiting(q: Query, ctx: HostApi, position: string, cfg: Cfg): Promise<Effect[]> {
  const { rows } = await q(
    `select a.repo, a.number from adoptions a where a.state = 'active'
       and (a.merge_asked_at < now() - interval '${MERGE_WAIT}' or a.rounded_at is null or a.rounded_at < now() - interval '30 minutes'
            or exists (select 1 from asks k where k.repo = a.repo and k.number = a.number and k.head = a.head and k.kind = 'rerun' and k.at < now() - interval '3 minutes' and (a.rounded_at is null or a.rounded_at < k.at + interval '3 minutes')))
     order by a.rounded_at nulls first limit ${WAITING_PER_TICK}`,
  );
  return each("the round of", rows.map((r) => ({ repo: String(r.repo), number: Number(r.number) })), (pr) => again(q, ctx, position, pr, cfg));
}

/** The tick's handler: nothing runs while Ship is paused. */
export async function onTick(q: Query, ctx: HostApi, raw: unknown, cfg: Cfg): Promise<Effect[]> {
  const position = z.object({ position: z.string() }).loose().parse(raw).position;
  if (cfg.paused) return [];
  const out = await waiting(q, ctx, position, cfg);
  if (await due(q, "quiet")) out.push(...(await quiet(q, ctx, position, cfg)));
  if (await due(q, "sweep")) out.push(...(await sweep(q, ctx, position, cfg)));
  return out;
}
