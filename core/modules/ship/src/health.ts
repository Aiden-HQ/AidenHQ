import { retryAtOf, type HostApi } from "@aidenhq/core-sdk";
import { parseEvent, prsOf } from "./events.ts";
import { effective } from "./settings.ts";
import { readConfig } from "./subscriber.ts";

// Ship's own health (legacy loop.ts healthOf): degraded while some repo's scan or PR's pass, keyed by repo or
// `repo#number`, has failed every time it was tried for 15 minutes, or while GitHub refuses a merge. The kernel's
// `module.health` carries it to the fleet's settler. Stored (health_failing, health_told), so a restarted worker keeps what it
// saw: ok is told only with evidence, a success observed after the degraded report (the failing pass passed, its PR closed, the
// refused merges ended); never at a start, never because a failure aged out.

/** How long a pass may keep failing before Ship says so: a few failed passes are a blip, not a stuck loop. */
const DEGRADED_MS = 15 * 60_000;
type State = { state: "ok" } | { state: "degraded"; detail: string; what: string };
type Db = Pick<HostApi["db"], "query">;
const PR_KEY = /([\w.-]+\/[\w.-]+)#(\d+)$/;
const REPO_KEY = /([\w.-]+\/[\w.-]+)$/;
/** What a degraded report on refused merges is told as, so its end is known for what it is. */
const REFUSED = "refused merges";

export class Health {
  private refusal: string | undefined;

  async failed(db: Db, key: string, err: unknown): Promise<void> {
    const words = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    await db.query("insert into health_failing (key, since, last, count, err) values ($1, now(), now(), 1, $2) on conflict (key) do update set last = now(), count = health_failing.count + 1, err = $2", [key, words]);
  }

  /** A pass that was failing succeeded: that is the evidence an ok carries. */
  async passed(db: Db, key: string): Promise<void> {
    await retire(db, key, `${key} passed at ${new Date().toISOString()}`);
  }

  /** `works`: whether Ship still works a repo (from its settings; absent when they could not be read). */
  async state(db: Db, works?: (repo: string) => boolean): Promise<State> {
    // A failing PR that closed, or a repo Ship no longer works, is no longer tried: that is observed (the evidence), and it is dropped.
    for (const key of (await db.query("select key from health_failing")).rows.map((r) => String(r.key))) {
      const pr = PR_KEY.exec(key);
      if (pr) {
        const args = [pr[1]!.toLowerCase(), Number(pr[2])];
        const open = await db.query("select 1 from adoptions where repo = $1 and number = $2 and state <> 'closed' union all select 1 from watched where repo = $1 and number = $2", args);
        if (!open.rowCount) await retire(db, key, `${key}: its pull request closed, so Ship no longer works it`);
        continue;
      }
      const repo = REPO_KEY.exec(key)?.[1]?.toLowerCase();
      if (repo && works && !works(repo)) await retire(db, key, `${key}: Ship no longer works ${repo}`);
    }
    const { rows } = await db.query("select key, count, err, to_json(since) #>> '{}' as since from health_failing where last - since >= $1 * interval '1 millisecond' order by since, key", [DEGRADED_MS]);
    const f = rows[0];
    if (!f) return { state: "ok" };
    const what = String(f.key);
    return { state: "degraded", what, detail: `${rows.length} failing for 15+ min; ${what}: ${String(f.count)} passes failed since ${String(f.since)}, the latest: ${String(f.err)}`.slice(0, 300) };
  }

  /** Tells the kernel a degraded state when it, or what it names, changed since what was last told; ok only with the evidence of a
   *  recovery observed since. Never fails the pass it follows. `refused`: the PRs whose merge GitHub refuses (`refusedMerges`). */
  async report(ctx: HostApi, refused?: State | "unknown", works?: (repo: string) => boolean): Promise<void> {
    try {
      const mine = await this.state(ctx.db, works);
      const s = mine.state === "ok" && refused && refused !== "unknown" ? refused : mine;
      const told = (await ctx.db.query("select said, evidence from health_told")).rows[0];
      if (s.state === "degraded") {
        const said = s === refused ? REFUSED : `degraded ${s.what}`;
        if (said === told?.said && s !== refused) return;
        if (s === refused && told?.said === REFUSED && told.evidence === s.detail) return;
        // Recorded before it is told (a stop between leaves a record an ok can clear), and put back if the kernel refuses it.
        // Evidence counts only from after this report (a refusal's words are kept, so a change of words is told again).
        await ctx.db.query("insert into health_told (said, evidence) values ($1, $2) on conflict (one) do update set said = $1, evidence = $2", [said, s === refused ? s.detail : null]);
        try {
          await ctx.host("module.health", { state: "degraded", detail: s.detail });
        } catch (err) {
          if (told) await ctx.db.query("update health_told set said = $1, evidence = $2", [told.said, told.evidence]);
          else await ctx.db.query("delete from health_told");
          throw err;
        }
        return;
      }
      if (!told || told.said === "ok") return;
      // Whether GitHub still refuses a merge could not be read: no ok is claimed from that.
      if (told.said === REFUSED && refused === "unknown") return;
      // The refusals ended: each PR merged, moved to a new head, or left Ship (read from its rows).
      const evidence = told.said === REFUSED ? "no merge GitHub refused is left: each merged, moved to a new head or left Ship" : told.evidence;
      if (typeof evidence !== "string") return;
      await ctx.host("module.health", { state: "ok", evidence });
      await ctx.db.query("update health_told set said = 'ok', evidence = null");
    } catch (err) {
      // Never out of the pass it follows (a kernel that refuses the report included); said once per reason.
      const why = err instanceof Error ? err.message : String(err);
      if (why !== this.refusal) console.error(`ship: its health could not be reported: ${why}`);
      this.refusal = why;
    }
  }
}

/** A failing pass is over: its row goes and its evidence is kept, in one statement. */
async function retire(db: Db, key: string, evidence: string): Promise<void> {
  await db.query("with gone as (delete from health_failing where key = $1 returning key) update health_told set evidence = $2 where said <> $3 and exists (select 1 from gone)", [key, evidence.slice(0, 300), REFUSED]);
}

export const health = new Health();

/** The PRs whose merge GitHub refuses (a missing App permission, a branch rule: subscriber.ts `onOutcome`), as Ship's degraded state:
 *  the fleet's settler reads it (fleet_status `degraded_modules`) and sees to the cause while Ship asks again hourly. Read from Ship's
 *  rows, so it holds across restarts, names GitHub's latest words, and ends once each merges, moves on or leaves Ship. */
async function refusedMerges(ctx: HostApi): Promise<State | undefined> {
  // Only what Ship still asks: none while it is paused, none of a repo it is off for.
  const cfg = await readConfig(ctx);
  if (cfg.paused) return undefined;
  const { rows: all } = await ctx.db.query("select repo, number, refused from adoptions where state = 'active' and refused is not null order by refused_at desc nulls last, number");
  const rows = all.filter((r) => effective(cfg.raw, String(r.repo), cfg.fleet)?.enabled);
  const first = rows[0];
  if (!first) return undefined;
  const detail = `${rows.length} PR merge${rows.length === 1 ? "" : "s"} refused by GitHub (asked again hourly); ${String(first.repo)}#${String(first.number)}: ${String(first.refused)}`.slice(0, 300);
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
    const cfg = await readConfig(ctx).catch(() => undefined);
    const works = cfg ? (repo: string) => effective(cfg.raw, repo, cfg.fleet)?.enabled === true : undefined;
    await h.report(ctx, await refusedMerges(ctx).catch(() => "unknown" as const), works);
  }
}
