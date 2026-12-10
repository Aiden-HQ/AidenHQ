import { retryAtOf, type HostApi } from "@aidenhq/core-sdk";
import { isWaitCode, waitOf } from "./round.ts";
import { parseEvent, prsOf } from "./events.ts";
import { effective } from "./settings.ts";
import { readConfig } from "./subscriber.ts";

// Ship's own health (legacy loop.ts healthOf): degraded while some repo's scan or PR's pass, keyed by repo or
// `repo#number`, has failed every time it was tried for 15 minutes, or while GitHub refuses a merge. The kernel's
// `module.health` carries it to the fleet's settler. Stored (health_failing, health_told), so a restarted worker keeps what it
// saw: ok is told only with evidence, a success observed after the degraded report (the failing pass passed, its PR closed, the
// refused merges ended); never at a start, never because a failure aged out. A PR stuck past its wait's bound is its own incident
// (`stuckPrs`), never module health.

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

  /** A pass that was failing succeeded: that is the evidence an ok carries. A PR's pass that succeeds, by whatever path (an event, its
   *  round, the quiet duty), ends every failing pass of that PR: they are its work, and it is working. */
  async passed(db: Db, key: string): Promise<void> {
    const pr = PR_KEY.exec(key);
    const same = pr ? (await db.query("select key from health_failing")).rows.map((r) => String(r.key)).filter((k) => PR_KEY.exec(k)?.slice(1, 3).join("#").toLowerCase() === pr.slice(1, 3).join("#").toLowerCase()) : [];
    await retire(db, [...new Set([key, ...same])], `${key} passed at ${new Date().toISOString()}`);
  }

  /** `works`: whether Ship still works a repo (from its settings; absent when they could not be read). */
  async state(db: Db, works?: (repo: string) => boolean): Promise<State> {
    // A failing PR seen closed, or a repo Ship no longer works, is no longer tried: that is observed (the evidence), and it is
    // dropped. A PR with no row yet is not proof of anything: its failure stays until it passes.
    for (const key of (await db.query("select key from health_failing")).rows.map((r) => String(r.key))) {
      const pr = PR_KEY.exec(key);
      const repo = (pr?.[1] ?? REPO_KEY.exec(key)?.[1])?.toLowerCase();
      if (repo && works && !works(repo)) {
        await retire(db, [key], `${key}: Ship no longer works ${repo}`);
        continue;
      }
      if (!pr) continue;
      const closed = await db.query("select 1 from adoptions where repo = $1 and number = $2 and state = 'closed'", [repo, Number(pr[2])]);
      if (closed.rowCount) await retire(db, [key], `${key}: its pull request closed, so Ship no longer works it`);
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
      const told = (await ctx.db.query("select said, evidence, sent from health_told")).rows[0];
      if (s.state === "degraded") {
        const said = s === refused ? REFUSED : `degraded ${s.what}`;
        if (told?.sent === true && said === told.said && (s !== refused || told.evidence === s.detail)) return;
        // Recorded before it is told and marked sent once the kernel took it: an unsent one is told again by the next pass.
        // Evidence counts only from after this report (a refusal's words are kept, so a change of words is told again).
        await ctx.db.query("insert into health_told (said, evidence, sent) values ($1, $2, false) on conflict (one) do update set said = $1, evidence = $2, sent = false", [said, s === refused ? s.detail : null]);
        await ctx.host("module.health", { state: "degraded", detail: s.detail });
        await ctx.db.query("update health_told set sent = true");
        return;
      }
      if (!told || told.said === "ok") return;
      // Whether GitHub still refuses a merge could not be read: no ok is claimed while it is unknown.
      if (refused === "unknown") return;
      // The refusals ended: each PR merged, moved to a new head, or left Ship (read from its rows).
      const evidence = told.said === REFUSED ? "no merge GitHub refused is left among the PRs Ship works: each merged, moved to a new head, left Ship or its repo was turned off" : told.evidence;
      if (typeof evidence !== "string") return;
      await ctx.host("module.health", { state: "ok", evidence });
      await ctx.db.query("update health_told set said = 'ok', evidence = null, sent = true");
    } catch (err) {
      // Never out of the pass it follows (a kernel that refuses the report included); said once per reason.
      const why = err instanceof Error ? err.message : String(err);
      if (why !== this.refusal) console.error(`ship: its health could not be reported: ${why}`);
      this.refusal = why;
    }
  }
}

/** A failing pass is over: its row goes and its evidence is kept, in one statement. After an upgrade (`unknown`: what the release
 *  before told), any pass that succeeds is that evidence. */
async function retire(db: Db, keys: string[], evidence: string): Promise<void> {
  await db.query("with gone as (delete from health_failing where key = any($1::text[]) returning key) update health_told set evidence = $2 where said <> $3 and (exists (select 1 from gone) or said = 'unknown')", [keys, evidence.slice(0, 300), REFUSED]);
}

export const health = new Health();

/** The PRs whose merge GitHub refuses (a missing App permission, a branch rule: subscriber.ts `onOutcome`), as Ship's degraded state:
 *  the fleet's settler reads it (fleet_status `degraded_modules`) and sees to the cause while Ship asks again (backing off to hourly). Read from Ship's
 *  rows, so it holds across restarts, names GitHub's latest words, and ends once each merges, moves on or leaves Ship. */
async function refusedMerges(ctx: HostApi): Promise<State | undefined | "unknown"> {
  // Only what Ship still asks, none of a repo it is off for. Paused, nothing is asked or observed: whether a refusal stands is unknown.
  const cfg = await readConfig(ctx);
  if (cfg.paused) return "unknown";
  const { rows: all } = await ctx.db.query("select repo, number, refused from adoptions where state = 'active' and refused is not null order by refused_at desc nulls last, number");
  const rows = all.filter((r) => effective(cfg.raw, String(r.repo), cfg.fleet)?.enabled);
  const first = rows[0];
  if (!first) return undefined;
  const detail = `${rows.length} PR merge${rows.length === 1 ? "" : "s"} refused by GitHub (asked again, at most hourly); ${String(first.repo)}#${String(first.number)}: ${String(first.refused)}`.slice(0, 300);
  return { state: "degraded", what: detail, detail };
}

/** A stuck PR as an incident: one cause per PR and wait kind, one episode per head and wait start. */
type Stuck = { cause: string; episode: string; repo: string; number: number; title: string; body: string };

/**
 * The PRs that are stuck, each raised as its own incident for the fleet's settler: a wait owned by a machine (Ship itself, the
 * Engineer's fix, GitHub, the approval checker, code review) past its bound (round.ts `WAITS`). GitHub's merge refusals stay
 * module-wide (`refusedMerges`). A person's wait is never stuck: the PR says it, and a review is asked. Each is resolved only on observed progress: its
 * wait cleared or changed, or its PR closed. Nothing is read or told while Ship is paused (a pause is no progress).
 */
async function stuckPrs(ctx: HostApi): Promise<void> {
  const cfg = await readConfig(ctx);
  if (cfg.paused) return;
  const { rows } = await ctx.db.query("select repo, number, head, wait_code, wait_why, (extract(epoch from now() - wait_since) * 1000)::float8 as age, to_json(wait_since) #>> '{}' as since from adoptions where state = 'active' and wait_since is not null");
  const now: Stuck[] = rows.flatMap((r) => {
    const [repo, number, head] = [String(r.repo), Number(r.number), String(r.head)];
    const at = (kind: string, episode: string, title: string, body: string): Stuck[] => [{ cause: `pr:${repo}/${number}:${kind}`.slice(0, 160), episode, repo, number, title, body: body.slice(0, 2000) }];
    if (!effective(cfg.raw, repo, cfg.fleet)?.enabled) return [];
    if (!isWaitCode(r.wait_code)) return [];
    const w = waitOf(r.wait_code);
    if (w.bound === null || Number(r.age) <= w.bound) return [];
    return at(r.wait_code, `${head}:${String(r.since)}`, `${repo}#${number} waits on ${w.owner} past its bound`, `https://github.com/${repo}/pull/${number} waits on ${w.owner} since ${String(r.since)}: ${String(r.wait_why)}`);
  });
  const raised = new Map((await ctx.db.query("select cause, episode, repo, number from stuck")).rows.map((r) => [String(r.cause), r]));
  for (const s of now) {
    if (raised.get(s.cause)?.episode === s.episode) continue;
    await ctx.host("incident.raise", { cause: s.cause, episode: s.episode, title: s.title, body: s.body });
    await ctx.db.query("insert into stuck (cause, episode, repo, number) values ($1, $2, $3, $4) on conflict (cause) do update set episode = $2", [s.cause, s.episode, s.repo, s.number]);
  }
  const still = new Set(now.map((s) => `${s.cause} ${s.episode}`));
  for (const [cause, r] of raised) {
    if (still.has(`${cause} ${String(r.episode)}`)) continue;
    // Off for its repo now: no progress was observed, so the incident stays open.
    const repo = String(r.repo);
    if (!effective(cfg.raw, repo, cfg.fleet)?.enabled) continue;
    const row = (await ctx.db.query("select state, wait_code from adoptions where repo = $1 and number = $2", [repo, r.number])).rows[0];
    const evidence = !row || row.state === "closed" ? `${repo}#${String(r.number)} closed` : `${repo}#${String(r.number)} moved on: now ${row.wait_code === null ? "acting" : `waiting on ${String(row.wait_code)}`}`;
    await ctx.host("incident.resolve", { cause, episode: r.episode, evidence });
    await ctx.db.query("delete from stuck where cause = $1 and episode = $2", [cause, r.episode]);
  }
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
    await stuckPrs(ctx).catch((err: unknown) => console.error(`ship: its stuck PRs could not be told: ${err instanceof Error ? err.message : String(err)}`));
  }
}
