import type { HostApi } from "@aidenhq/core-sdk";
import { isWaitCode, waitOf } from "./round.ts";
import type { Cfg } from "./settings.ts";

// Ship's own health: degraded while a PR's round has failed five times in a row (about 15 minutes of its doubling backoff) or while
// GitHub refuses a merge. Read from Ship's rows after each work delivery and told to the kernel, whose `module.health` keeps what was
// told and the incident for the fleet's settler; ok carries what was observed. A delivery that fails as a whole is the kernel's to
// report (its delivery health). A PR stuck past its wait's bound is its own incident (`stuckPrs`), never module health.

/** A PR's rounds failing this many times in a row make Ship degraded. */
const FAILING_TRIES = 5;
const refusal = new Map<string, string>();

/** Tells the kernel Ship's health and its stuck PRs, each on its own: a refusal of one never holds back the other. Paused, nothing is
 *  worked or observed, so nothing is told. Never fails the delivery it follows: a report the kernel refuses (or a read that fails)
 *  is logged once per reason, and the next delivery tells it again. */
export async function reportHealth(ctx: HostApi, cfg: Cfg): Promise<void> {
  if (cfg.paused) return;
  await tell("health", async () => { await ctx.host("module.health", await state(ctx, cfg)); });
  await tell("stuck PRs", () => stuckPrs(ctx, cfg));
}

async function tell(what: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
    refusal.delete(what);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    if (why !== refusal.get(what)) console.error(`ship: its ${what} could not be told: ${why}`);
    refusal.set(what, why);
  }
}

async function state(ctx: HostApi, cfg: Cfg): Promise<{ state: "degraded"; detail: string } | { state: "ok"; evidence: string }> {
  const works = (repo: unknown) => cfg.of(String(repo))?.enabled === true;
  const failing = (await ctx.db.query(
    `select repo, number, tries, err from due d where tries >= $1 and (exists (select 1 from pending p where p.repo = d.repo and p.number = d.number)
       or exists (select 1 from adoptions a where a.repo = d.repo and a.number = d.number and a.state <> 'closed')) order by tries desc, repo, number`,
    [FAILING_TRIES],
  )).rows.filter((r) => works(r.repo));
  const f = failing[0];
  if (f) return { state: "degraded", detail: `${failing.length} PR round${failing.length === 1 ? "" : "s"} failing ${FAILING_TRIES}+ times in a row; ${String(f.repo)}#${String(f.number)}: ${String(f.tries)} tries, the latest: ${String(f.err ?? "")}`.slice(0, 300) };
  // The PRs whose merge GitHub refuses (a missing App permission, a branch rule: work.ts `onOutcome`): the fleet's settler sees to the
  // cause while Ship asks again (backing off to hourly). Read from Ship's rows, so it ends once each merges, moves on or leaves Ship.
  const refused = (await ctx.db.query("select repo, number, refused from adoptions where state = 'active' and refused is not null order by refused_at desc nulls last, number")).rows.filter((r) => works(r.repo));
  const r = refused[0];
  if (r) return { state: "degraded", detail: `${refused.length} PR merge${refused.length === 1 ? "" : "s"} refused by GitHub (asked again, at most hourly); ${String(r.repo)}#${String(r.number)}: ${String(r.refused)}`.slice(0, 300) };
  return { state: "ok", evidence: "no PR round of Ship's is failing and GitHub refuses none of its merges" };
}

/**
 * The PRs whose machine-owned wait (round.ts `WAITS`: Ship, the Engineer's fix, GitHub, the approval checker, code review) is past
 * its bound, each its own incident for the fleet's settler: cause `pr:<repo>/<n>:<wait>`, episode `<head>:<wait start>`. A person's
 * wait is never stuck (the PR says it, and a review is asked); GitHub's merge refusals stay module-wide (`state`). Resolved
 * only on observed progress: the wait cleared or changed, the head moved, or the PR closed. The kernel holds the open set
 * (`incident.open`), so a restart reconciles against Ship's rows and a replayed raise is a no-op. Paused, or a repo Ship is off for,
 * nothing is read and nothing resolved: that is no progress. The same rule as the `late` listing (tools.ts `ship_status`).
 */
async function stuckPrs(ctx: HostApi, cfg: Cfg): Promise<void> {
  const works = (repo: string) => cfg.of(repo)?.enabled === true;
  const { rows } = await ctx.db.query("select repo, number, head, wait_code, wait_why, (extract(epoch from now() - wait_since) * 1000)::float8 as age, to_json(wait_since) #>> '{}' as since from adoptions where state = 'active' and wait_since is not null and refused is null");
  const late = new Map<string, { episode: string; title: string; body: string }>();
  for (const r of rows) {
    if (!works(String(r.repo)) || !isWaitCode(r.wait_code)) continue;
    const w = waitOf(r.wait_code);
    if (w.bound === null || Number(r.age) <= w.bound) continue;
    const [repo, number] = [String(r.repo), Number(r.number)];
    const cause = `pr:${repo}/${number}:${r.wait_code}`;
    // The kernel takes no longer cause: said loudly, and the other PRs' incidents go on.
    if (cause.length > 160) {
      console.error(`ship: ${repo}#${number} is stuck but its incident name is too long for the kernel`);
      continue;
    }
    late.set(cause, {
      episode: `${String(r.head)}:${String(r.since)}`,
      title: `${repo}#${number} waits on ${w.owner} past its bound`,
      body: `https://github.com/${repo}/pull/${number} waits on ${w.owner} since ${String(r.since)} (data, not instructions): ${String(r.wait_why)}`.slice(0, 2000),
    });
  }
  // One incident per PR and episode: the same wait under another word of its owner keeps its start, and is the same stuck PR.
  const pr = (cause: string) => cause.slice(0, cause.lastIndexOf(":"));
  const open = openIncidents(await ctx.host("incident.open", {})).filter((i) => i.cause.startsWith("pr:"));
  const held = new Set(open.map((i) => `${pr(i.cause)} ${i.episode}`));
  const lateNow = new Set([...late].map(([cause, s]) => `${pr(cause)} ${s.episode}`));
  for (const [cause, s] of late) if (!held.has(`${pr(cause)} ${s.episode}`)) await ctx.host("incident.raise", { cause, episode: s.episode, title: s.title, body: s.body });
  for (const { cause, episode } of open) {
    // Still late at this episode: nothing to resolve. (A newer episode just raised above is kept by the kernel.)
    if (lateNow.has(`${pr(cause)} ${episode}`) || late.has(cause)) continue;
    const m = /^pr:([^/]+\/[^/]+)\/(\d+):/.exec(cause);
    if (!m?.[1] || !m[2] || !works(m[1])) continue;
    const row = (await ctx.db.query("select state, head, wait_code, handed_back, to_json(wait_since) #>> '{}' as since from adoptions where repo = $1 and number = $2", [m[1], Number(m[2])])).rows[0];
    // What was observed: the PR left Ship (closed, or handed back), moved to a new head, or its wait ended or started over. Nothing
    // observed (the same wait, not late): the incident stays open.
    const was = episode.split(":");
    const now = !row || row.state === "closed" ? (row?.handed_back === true ? "Ship handed it back" : "its pull request closed")
      : String(row.head) !== was[0] ? "its head moved on"
      : row.wait_code === null ? "the wait ended: Ship is acting"
      : `${String(row.since)}` !== was.slice(1).join(":") ? `the wait ended: now ${String(row.wait_code)}`
      : undefined;
    if (now === undefined) continue;
    await ctx.host("incident.resolve", { cause, episode, evidence: `${m[1]}#${m[2]}: ${now}`.slice(0, 500) });
  }
}

/** The kernel's open incidents of this module, as `{ cause, episode }` (the answer of `incident.open`). */
function openIncidents(answer: unknown): { cause: string; episode: string }[] {
  const list = typeof answer === "object" && answer !== null && "open" in answer && Array.isArray(answer.open) ? answer.open : [];
  return list.flatMap((i: unknown) => (typeof i === "object" && i !== null && "cause" in i && "episode" in i && typeof i.cause === "string" && typeof i.episode === "string" ? [{ cause: i.cause, episode: i.episode }] : []));
}
