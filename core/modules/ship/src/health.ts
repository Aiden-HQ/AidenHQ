import { retryAtOf, type HostApi } from "@aidenhq/core-sdk";
import { isWaitCode, waitOf } from "./round.ts";
import { parseEvent, prsOf } from "./events.ts";
import { effective } from "./settings.ts";
import { readConfig } from "./subscriber.ts";

// Ship's own health (legacy loop.ts healthOf): degraded while some repo's scan or PR's pass, keyed by repo or
// `repo#number`, has failed every time it was tried for 15 minutes. The kernel's `module.health` carries it to the fleet's
// settler (fleet_status `degraded_modules`, incident `module:ship`). Stored (health_failing, health_told), so a restarted worker
// keeps what it saw: it reports ok only after observing the recovery (the pass succeeds, or its PR is no longer Ship's).

/** How long a pass may keep failing before Ship says so: a few failed passes are a blip, not a stuck loop. */
const DEGRADED_MS = 15 * 60_000;
type State = { state: "ok" } | { state: "degraded"; detail: string; what: string };
type Db = Pick<HostApi["db"], "query">;

export class Health {
  async failed(db: Db, key: string, err: unknown): Promise<void> {
    const words = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    await db.query("insert into health_failing (key, since, last, count, err) values ($1, now(), now(), 1, $2) on conflict (key) do update set last = now(), count = health_failing.count + 1, err = $2", [key, words]);
  }

  async passed(db: Db, key: string): Promise<void> {
    await db.query("delete from health_failing where key = $1", [key]);
  }

  async state(db: Db): Promise<State> {
    // A failing PR that is no longer Ship's (its adoption closed or gone, no quiet watch) is no longer tried: observed, it is dropped.
    const keys = (await db.query("select key from health_failing")).rows.map((r) => String(r.key));
    for (const key of keys) {
      const pr = /([\w.-]+\/[\w.-]+)#(\d+)$/.exec(key);
      if (!pr) continue;
      const args = [pr[1]!.toLowerCase(), Number(pr[2])];
      const kept = await db.query("select 1 from adoptions where repo = $1 and number = $2 and state <> 'closed' union all select 1 from watched where repo = $1 and number = $2", args);
      if (!kept.rowCount) await db.query("delete from health_failing where key = $1", [key]);
    }
    const { rows } = await db.query(`select key, count, err, to_json(since) #>> '{}' as since from health_failing where last - since >= $1 * interval '1 millisecond' order by since, key`, [DEGRADED_MS]);
    const f = rows[0];
    if (!f) return { state: "ok" };
    const what = String(f.key);
    return { state: "degraded", what, detail: `${rows.length} failing for 15+ min; ${what}: ${String(f.count)} passes failed since ${String(f.since)}, the latest: ${String(f.err)}`.slice(0, 300) };
  }

  /** Tells the kernel when the state, or the pass it names, changed since what was last told (stored, so a restart repeats
   *  nothing and clears nothing). Never fails the pass it follows. `stuck`: the PRs that are stuck (`stuckPrs`). */
  async report(ctx: HostApi, stuck?: State): Promise<void> {
    try {
      const mine = await this.state(ctx.db);
      const s = mine.state === "ok" && stuck ? stuck : mine;
      const said = s.state === "ok" ? "ok" : `degraded ${s.what}`;
      const told = (await ctx.db.query("select said from health_told")).rows[0]?.said;
      // Nothing was ever told: the kernel knows no trouble of Ship's, so an ok has nothing to clear.
      if (said === (told ?? "ok")) return;
      await ctx.host("module.health", s.state === "ok" ? s : { state: s.state, detail: s.detail });
      await ctx.db.query("insert into health_told (said) values ($1) on conflict (one) do update set said = $1", [said]);
    } catch (err) {
      console.error(`ship: its health could not be reported: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export const health = new Health();

/**
 * The PRs that are stuck, as Ship's degraded state: a merge GitHub refuses (asked again hourly), or a wait owned by a machine (Ship
 * itself, the Engineer's fix, GitHub, the approval checker, code review) past its bound (round.ts `WAITS`). The fleet's settler reads it
 * (fleet_status `degraded_modules`) and sees to the cause while Ship keeps retrying. Read from Ship's rows, so it holds across restarts,
 * names the oldest, and ends once each moves on or leaves Ship. A person's wait is never stuck: the PR says it, and a review is asked.
 */
async function stuckPrs(ctx: HostApi): Promise<State | undefined> {
  // Only what Ship still works: none while it is paused, none of a repo it is off for.
  const cfg = await readConfig(ctx);
  if (cfg.paused) return undefined;
  const { rows } = await ctx.db.query("select repo, number, refused, wait_code, wait_why, (extract(epoch from now() - wait_since) * 1000)::float8 as age, to_json(wait_since) #>> '{}' as since from adoptions where state = 'active' and (refused is not null or wait_since is not null) order by refused_at desc nulls last, wait_since nulls last, number");
  const stuck = rows.filter((r) => effective(cfg.raw, String(r.repo), cfg.fleet)?.enabled).flatMap((r) => {
    if (r.refused !== null) return [{ r, why: `GitHub refuses its merge, asked again hourly: ${String(r.refused)}` }];
    if (!isWaitCode(r.wait_code)) return [];
    const w = waitOf(r.wait_code);
    return w.bound !== null && Number(r.age) > w.bound ? [{ r, why: `waits on ${w.owner} since ${String(r.since)}: ${String(r.wait_why)}` }] : [];
  });
  const first = stuck[0];
  if (!first) return undefined;
  const detail = `${stuck.length} PR${stuck.length === 1 ? "" : "s"} stuck; ${String(first.r.repo)}#${String(first.r.number)}: ${first.why}`.slice(0, 300);
  return { state: "degraded", what: detail, detail };
}

/** What a pass is about: a PR (`repo#number`) or a repo. */
export function passKey(item: unknown): string {
  if (typeof item === "string") return item.toLowerCase();
  if (typeof item === "object" && item !== null && "repo" in item && "number" in item) return `${String(item.repo).toLowerCase()}#${String(item.number)}`;
  return JSON.stringify(item).slice(0, 200);
}

/** The passes a subscriber batch is (its events' PRs, else their repos; the handler for other events). */
function keysOf(handler: string, input: unknown): string[] {
  const events = typeof input === "object" && input !== null && "events" in input && Array.isArray(input.events) ? input.events : [];
  const keys = events.flatMap((raw: unknown) => {
    const e = parseEvent(raw);
    if (!e) return [handler];
    const prs = prsOf(e);
    return prs.length ? prs.map((n) => passKey({ repo: e.repo, number: n })) : [passKey(e.repo)];
  });
  return [...new Set(keys)];
}

/** Runs one subscriber batch, counting it as its passes' success or failure, then reports the health. */
export async function tracked<T>(handler: string, input: unknown, ctx: HostApi, run: () => Promise<T>, h: Health = health): Promise<T> {
  const keys = keysOf(handler, input);
  try {
    const out = await run();
    for (const k of keys) await h.passed(ctx.db, k).catch(() => undefined);
    return out;
  } catch (err) {
    // Waiting for a reset the vendor named is not a failing pass: the kernel holds the batch until then.
    if (retryAtOf(err) === undefined) for (const k of keys) await h.failed(ctx.db, k, err).catch(() => undefined);
    throw err;
  } finally {
    await h.report(ctx, await stuckPrs(ctx).catch(() => undefined));
  }
}
