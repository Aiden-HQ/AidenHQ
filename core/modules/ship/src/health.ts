import { retryAtOf, type HostApi } from "@aidenhq/core-sdk";
import { parseEvent, prsOf } from "./events.ts";
import { effective } from "./settings.ts";
import { readConfig } from "./subscriber.ts";

// Ship's own health (legacy loop.ts healthOf): degraded while some repo's scan or PR's pass, keyed by repo or
// `repo#number`, has failed every time it was tried for 15 minutes. The kernel's `module.health` carries it to the fleet's
// settler (fleet_status `degraded_modules`, incident `module:ship`); a later success clears it. In memory: a restarted
// worker starts over and reports ok once, clearing what an earlier process left.

/** How long a pass may keep failing before Ship says so: a few failed passes are a blip, not a stuck loop. */
const DEGRADED_MS = 15 * 60_000;
/** A key with no failure this long is no longer being tried (its PR closed, its events stopped): it is dropped. */
const STALE_MS = 60 * 60_000;
type Failing = { since: number; last: number; count: number; err: string };
type State = { state: "ok" } | { state: "degraded"; detail: string; what: string };

export class Health {
  private readonly failing = new Map<string, Failing>();
  private told: string | undefined;

  failed(key: string, err: unknown, now = Date.now()): void {
    const f = this.failing.get(key);
    const words = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    this.failing.set(key, { since: f?.since ?? now, last: now, count: (f?.count ?? 0) + 1, err: words });
  }

  passed(key: string): void {
    this.failing.delete(key);
  }

  state(now = Date.now()): State {
    for (const [k, f] of this.failing) if (now - f.last > STALE_MS) this.failing.delete(k);
    const stuck = [...this.failing].filter(([, f]) => f.last - f.since >= DEGRADED_MS).sort(([, a], [, b]) => a.since - b.since);
    const [what, f] = stuck[0] ?? [];
    if (!what || !f) return { state: "ok" };
    return { state: "degraded", what, detail: `${stuck.length} failing for 15+ min; ${what}: ${f.count} passes failed since ${new Date(f.since).toISOString()}, the latest: ${f.err}`.slice(0, 300) };
  }

  /** Tells the kernel when the state, or the pass it names, changed (and once after a start). Never fails the pass it follows.
   *  `refused`: the PRs whose merge GitHub refuses (`refusedMerges`), degraded while any is. */
  async report(ctx: HostApi, now = Date.now(), refused?: State): Promise<void> {
    const mine = this.state(now);
    const s = mine.state === "ok" && refused ? refused : mine;
    const said = s.state === "ok" ? "ok" : `degraded ${s.what}`;
    if (said === this.told) return;
    try {
      await ctx.host("module.health", s.state === "ok" ? s : { state: s.state, detail: s.detail });
      this.told = said;
    } catch (err) {
      console.error(`ship: its health could not be reported: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export const health = new Health();

/** The PRs whose merge GitHub refuses (a missing App permission, a branch rule: subscriber.ts `onOutcome`), as Ship's degraded state:
 *  the fleet's settler reads it (fleet_status `degraded_modules`) and sees to the cause while Ship asks again (backing off to hourly). Read from Ship's
 *  rows, so it holds across restarts, names GitHub's latest words, and ends once each merges, moves on or leaves Ship. */
async function refusedMerges(ctx: HostApi): Promise<State | undefined> {
  // Only what Ship still asks: none while it is paused, none of a repo it is off for.
  const cfg = await readConfig(ctx);
  if (cfg.paused) return undefined;
  const { rows: all } = await ctx.db.query("select repo, number, refused from adoptions where state = 'active' and refused is not null order by refused_at desc nulls last, number");
  const rows = all.filter((r) => effective(cfg.raw, String(r.repo), cfg.fleet)?.enabled);
  const first = rows[0];
  if (!first) return undefined;
  const detail = `${rows.length} PR merge${rows.length === 1 ? "" : "s"} refused by GitHub or not yet called mergeable (asked again, at most hourly); ${String(first.repo)}#${String(first.number)}: ${String(first.refused)}`.slice(0, 300);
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
    for (const k of keys) h.passed(k);
    return out;
  } catch (err) {
    // Waiting for a reset the vendor named is not a failing pass: the kernel holds the batch until then.
    if (retryAtOf(err) === undefined) for (const k of keys) h.failed(k, err);
    throw err;
  } finally {
    await h.report(ctx, Date.now(), await refusedMerges(ctx).catch(() => undefined));
  }
}
