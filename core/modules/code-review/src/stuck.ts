// Code review's own waits past their bound, each its own incident for the fleet's settler (`incident.raise`, never critical):
// a mandatory review of an open PR's head that is queued and not started, running, being posted, failing again and again, or
// refused by GitHub again and again, longer than the module itself ever takes. Cause `pr:<owner>/<repo>/<n>:review-<kind>`,
// episode `<head>:<wait start>`. Resolved only on observed progress: the PR closed, its head moved, or the wait ended or started
// over. The kernel holds the open set (`incident.open`), so a restart reconciles against the rows and a replayed raise is a no-op.
// A repo no longer watched, or a head whose tier is not read yet, is not looked at: that is no observation.
import { text, type HostApi } from "@aidenhq/core-sdk";
import { entryOf, rowAuthorKind, sameCombo, tierOf, tierStamp, type Entry } from "./config.ts";
import { need, type Run } from "./coverage.ts";
import { loadConfig } from "./settings.ts";
import { POST_CONFIRM_MS, prRuns } from "./state.ts";

const MIN = 60_000;
/** How long each wait may last before it is stuck: past anything the module's own steps take (a start each pass, the check's
 *  180-minute timeout and a 30-minute probe, the post's confirmation bound, retries backing off to hourly). */
export const BOUNDS = { queued: 30 * MIN, running: 210 * MIN, posting: POST_CONFIRM_MS + 30 * MIN, failing: 180 * MIN, refused: 180 * MIN } as const;
type Kind = keyof typeof BOUNDS;
const KINDS: Kind[] = ["queued", "running", "posting", "failing", "refused"];
type Wait = { kind: Kind; since: Date };
const SMALLEST = Math.min(...Object.values(BOUNDS));

/** A draft or a manual fork is reviewed on request only (subscriber.ts autoReviews). */
const auto = (entry: Entry, p: { draft: boolean; fork: boolean }) => !(p.draft && !entry.drafts) && !(p.fork && entry.forks === "manual");

/** The waits of an open PR at its head, from the coverage decision (the one the gate reads); undefined when its tier is not read yet. */
async function waitsOf(ctx: HostApi, entry: Entry, pr: Record<string, unknown>): Promise<Wait[] | undefined> {
  const at = { repo: text(pr.repo), number: Number(pr.number) };
  const head = text(pr.head);
  const tier = pr.tier_head === head && pr.tier_config === tierStamp(entry, rowAuthorKind(pr)) ? tierOf(entry, text(pr.tier)) : undefined;
  if (!tier) return undefined;
  const runs = await prRuns(ctx.db, at, head, text(pr.base_ref));
  const n = need(tier.cfg, runs, head, auto(entry, { draft: pr.draft === true, fork: pr.fork === true }));
  const times = new Map((await ctx.db.query("select id, started_at, coalesce(post_claimed_at, ended_at) as posted_at from runs where id = any($1::text[])", [runs.map((r) => r.id)])).rows.map((r) => [text(r.id), r]));
  const time = (v: unknown) => (v instanceof Date ? v : v ? new Date(String(v)) : undefined);
  const out: Wait[] = [];
  for (const s of n.slots) {
    const r = s.run;
    if (!r) continue;
    const t = times.get(r.id);
    if (s.state === "running") out.push(r.status === "queued" ? { kind: "queued", since: new Date(r.created) } : { kind: "running", since: time(t?.started_at) ?? new Date(r.created) });
    else if (s.state === "posting") out.push({ kind: "posting", since: time(t?.posted_at) ?? new Date(r.ended ?? r.created) });
    // A failing review is one wait from its first failure since the combo last ran: each retry is the same stuck review.
    else if (s.state === "failed") out.push({ kind: "failing", since: new Date(firstFailure(runs, head, s.moment, r)) });
    else if (s.state === "post_refused") out.push({ kind: "refused", since: new Date(r.ended ?? r.created) });
  }
  return out;
}

/** When the run of a failing slot's combo first failed at this head, since its last review that ran. */
function firstFailure(runs: Run[], head: string, moment: string, newest: Run): number {
  const mine = runs.filter((x) => x.head === head && x.moment === moment && sameCombo(x, newest) && x.kind !== "oneoff");
  const good = Math.max(0, ...mine.filter((x) => x.status === "done").map((x) => x.created));
  return Math.min(...mine.filter((x) => x.status === "failed" && x.created > good).map((x) => x.created), newest.created);
}

const causeOf = (repo: string, number: number, kind: Kind) => `pr:${repo}/${number}:review-${kind}`;
const CAUSE = /^pr:([^/]+\/[^/]+)\/(\d+):review-([a-z]+)$/;

/** The kernel's open incidents of this module, as `{ cause, episode }`. */
function openOf(answer: unknown): { cause: string; episode: string }[] {
  const list = typeof answer === "object" && answer !== null && "open" in answer && Array.isArray(answer.open) ? answer.open : [];
  return list.flatMap((i: unknown) => (typeof i === "object" && i !== null && "cause" in i && "episode" in i && typeof i.cause === "string" && typeof i.episode === "string" ? [{ cause: i.cause, episode: i.episode }] : []));
}

/** Raises each wait now past its bound and resolves each open one whose progress the rows show. Run once a tick. */
export async function stuckReviews(ctx: HostApi): Promise<void> {
  const cfg = await loadConfig(ctx);
  const open = openOf(await ctx.host("incident.open", {})).filter((i) => CAUSE.test(i.cause));
  // Only PRs a mandatory review of their head has waited on longer than the smallest bound, and those with an open incident.
  const { rows } = await ctx.db.query(
    `select p.* from prs p where p.open and p.number > 0 and (
       exists (select 1 from runs r where r.repo = p.repo and r.number = p.number and r.head = p.head and r.mandatory and r.kind <> 'oneoff'
         and (r.status in ('queued', 'running', 'failed') or (r.status = 'done' and r.posted in ('pending', 'refused'))) and r.created_at < now() - make_interval(secs => $1))
       or (p.repo || '/' || p.number) = any($2::text[]))`,
    [SMALLEST / 1000, open.map((i) => { const m = CAUSE.exec(i.cause); return m ? `${m[1]}/${m[2]}` : ""; })],
  );
  const now = Date.now();
  const late = new Map<string, { episode: string; title: string; body: string }>();
  const seen = new Map<string, Wait[]>();
  for (const pr of rows) {
    const [repo, number] = [text(pr.repo), Number(pr.number)];
    const entry = entryOf(cfg, repo);
    if (!entry) continue;
    const waits = await waitsOf(ctx, entry, pr);
    if (!waits) continue;
    seen.set(`${repo}/${number}`, waits);
    for (const kind of KINDS) {
      const mine = waits.filter((w) => w.kind === kind);
      if (!mine.length) continue;
      const since = new Date(Math.min(...mine.map((w) => w.since.getTime())));
      if (now - since.getTime() <= BOUNDS[kind]) continue;
      const cause = causeOf(repo, number, kind);
      // The kernel takes no longer cause: said loudly, and the other PRs' incidents go on.
      if (cause.length > 160) {
        console.error(`code-review: ${repo}#${number}'s review is stuck but its incident name is too long for the kernel`);
        continue;
      }
      late.set(cause, {
        episode: `${text(pr.head)}:${since.toISOString()}`,
        title: `${repo}#${number}: code review ${kind === "failing" ? "keeps failing" : kind === "refused" ? "keeps being refused by GitHub" : `${kind} past its bound`}`,
        body: `The mandatory review of https://github.com/${repo}/pull/${number} at ${text(pr.head).slice(0, 12)} has been ${kind} since ${since.toISOString()}, longer than code review's own ${BOUNDS[kind] / MIN} minutes. Its run detail is on the code review page.`,
      });
    }
  }
  const held = new Set(open.map((i) => `${i.cause} ${i.episode}`));
  for (const [cause, s] of late) if (!held.has(`${cause} ${s.episode}`)) await ctx.host("incident.raise", { cause, episode: s.episode, title: s.title, body: s.body });
  for (const { cause, episode } of open) {
    if (late.get(cause)?.episode === episode) continue;
    const m = CAUSE.exec(cause);
    if (!m?.[1] || !m[2] || !m[3] || !entryOf(cfg, m[1])) continue;
    const key = `${m[1]}/${m[2]}`;
    const row = rows.find((r) => `${text(r.repo)}/${Number(r.number)}` === key) ?? (await ctx.db.query("select open, head from prs where repo = $1 and number = $2", [m[1], Number(m[2])])).rows[0];
    const [head, ...since] = episode.split(":");
    const waits = seen.get(key);
    // What was observed: the PR closed, moved to a new head, or its wait ended or started over. Nothing observed (a head whose
    // tier is not read yet): the incident stays open.
    const progress = !row || row.open !== true ? "its pull request closed"
      : text(row.head) !== head ? "its head moved on"
      : !waits ? undefined
      : !waits.some((w) => w.kind === m[3]) ? `the ${m[3]} wait ended`
      : !waits.some((w) => w.kind === m[3] && w.since.toISOString() === since.join(":")) ? `the ${m[3]} wait started over`
      : undefined;
    if (progress) await ctx.host("incident.resolve", { cause, episode, evidence: `${m[1]}#${m[2]}: ${progress}`.slice(0, 500) });
  }
}
