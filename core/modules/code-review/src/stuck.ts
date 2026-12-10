// Code review's own waits past their bound, each its own incident for the fleet's settler (`incident.raise`, never critical): an
// open PR whose head still waits on its mandatory reviews (queued, running, being posted, or failing or refused and retried)
// longer than the module itself ever takes. One wait per head and moment, from its first attempt, so a retry, a resend or a
// refusal is the same stuck review. Cause `pr:<owner>/<repo>/<n>:review-<moment>`, episode `<head>:<wait start>`. Resolved
// only on observed progress: the PR closed, its head moved, or the head's reviews of that moment are all posted (or no longer
// owed). The kernel holds the open set (`incident.open`), so a restart reconciles against the rows and a replayed raise is a
// no-op. A repo no longer watched, or a head whose tier is not read yet, is not looked at: that is no observation.
import { text, type HostApi } from "@aidenhq/core-sdk";
import { entryOf, rowAuthorKind, tierOf, tierStamp, type Entry } from "./config.ts";
import { need } from "./coverage.ts";
import { tickRoom } from "./runs.ts";
import { loadConfig } from "./settings.ts";
import { POST_CONFIRM_MS, prRuns } from "./state.ts";

const MIN = 60_000;
/** Past anything the module's own steps take: a start at the next pass, the check's 180-minute timeout, then the post's
 *  confirmation bound. A review still owed after that is stuck, whatever it is doing now. */
export const BOUND_MS = 10 * MIN + 180 * MIN + POST_CONFIRM_MS;

/** A draft or a manual fork is reviewed on request only (subscriber.ts autoReviews). */
const auto = (entry: Entry, p: { draft: boolean; fork: boolean }) => !(p.draft && !entry.drafts) && !(p.fork && entry.forks === "manual");

/** What an open PR's head waits on now, from the coverage decision (the one the gate reads): the moment its owed mandatory
 *  reviews belong to and the first attempt at it; null when it waits on nothing; undefined when its tier is not read yet. */
async function waitOf(ctx: HostApi, entry: Entry, pr: Record<string, unknown>): Promise<{ moment: string; since: Date } | null | undefined> {
  const at = { repo: text(pr.repo), number: Number(pr.number) };
  const head = text(pr.head);
  const tier = pr.tier_head === head && pr.tier_config === tierStamp(entry, rowAuthorKind(pr)) ? tierOf(entry, text(pr.tier)) : undefined;
  if (!tier) return undefined;
  const runs = await prRuns(ctx.db, at, head, text(pr.base_ref));
  const n = need(tier.cfg, runs, head, auto(entry, { draft: pr.draft === true, fork: pr.fork === true }));
  // A review on request only (`waiting`) waits on a person, never on the module.
  if (!n.moment || !n.slots.some((s) => s.state !== "covered" && s.state !== "waiting")) return null;
  // The wait began at the first attempt since the moment's last review that posted (a recheck after it is a new wait).
  const mine = runs.filter((r) => r.head === head && r.moment === n.moment && r.mandatory && r.kind !== "oneoff");
  const posted = Math.max(0, ...mine.filter((r) => r.status === "done" && r.posted === "posted").map((r) => r.created));
  const tries = mine.filter((r) => r.created > posted && r.status !== "skipped");
  if (!tries.length) return null;
  return { moment: n.moment, since: new Date(Math.min(...tries.map((r) => r.created))) };
}

const CAUSE = /^pr:([^/]+\/[^/]+)\/(\d+):review-([a-z]+)$/;

/** The kernel's open incidents of this module, as `{ cause, episode }`. */
function openOf(answer: unknown): { cause: string; episode: string }[] {
  const list = typeof answer === "object" && answer !== null && "open" in answer && Array.isArray(answer.open) ? answer.open : [];
  return list.flatMap((i: unknown) => (typeof i === "object" && i !== null && "cause" in i && "episode" in i && typeof i.cause === "string" && typeof i.episode === "string" ? [{ cause: i.cause, episode: i.episode }] : []));
}

/** Raises each wait now past its bound and resolves each open one whose progress the rows show. Run once a tick, within its room. */
export async function stuckReviews(ctx: HostApi): Promise<void> {
  const room = tickRoom(ctx);
  const cfg = await loadConfig(ctx);
  const open = openOf(await ctx.host("incident.open", {})).flatMap((i) => {
    const m = CAUSE.exec(i.cause);
    return m?.[1] && m[2] && m[3] ? [{ ...i, repo: m[1], number: Number(m[2]), moment: m[3] }] : [];
  });
  // PRs whose head has had a mandatory review owed longer than the bound, an attempt no later review of its moment posted over
  // (oldest first, as many as the tick's room takes), and those with an open incident.
  const { rows } = await ctx.db.query(
    `select p.* from prs p join lateral (select min(r.created_at) as since from runs r where r.repo = p.repo and r.number = p.number and r.head = p.head and r.mandatory and r.kind <> 'oneoff'
       and not (r.status = 'done' and r.posted = 'posted') and r.status <> 'skipped'
       and not exists (select 1 from runs d where d.repo = r.repo and d.number = r.number and d.head = r.head and d.moment = r.moment and d.mandatory and d.status = 'done' and d.posted = 'posted' and d.created_at > r.created_at)) w on true
     where p.open and p.number > 0 and ((w.since < now() - make_interval(secs => $1)) or (p.repo || '#' || p.number) = any($2::text[]))
     order by w.since nulls last`,
    [BOUND_MS / 1000, open.map((i) => `${i.repo}#${i.number}`)],
  );
  const now = Date.now();
  const held = new Set(open.map((i) => `${i.cause} ${i.episode}`));
  const looked = new Map<string, { moment: string; since: Date } | null>();
  for (const pr of rows) {
    if (!room()) return;
    const [repo, number] = [text(pr.repo), Number(pr.number)];
    const entry = entryOf(cfg, repo);
    if (!entry) continue;
    const wait = await waitOf(ctx, entry, pr);
    if (wait === undefined) continue;
    looked.set(`${repo}#${number}`, wait);
    if (!wait || now - wait.since.getTime() <= BOUND_MS) continue;
    const cause = `pr:${repo}/${number}:review-${wait.moment}`;
    // The kernel takes no longer cause: said loudly, and the other PRs' incidents go on.
    if (cause.length > 160) {
      console.error(`code-review: ${repo}#${number}'s review is stuck but its incident name is too long for the kernel`);
      continue;
    }
    const episode = `${text(pr.head)}:${wait.since.toISOString()}`;
    if (held.has(`${cause} ${episode}`)) continue;
    await ctx.host("incident.raise", {
      cause, episode,
      title: `${repo}#${number}: code review owed past its bound`,
      body: `The mandatory ${wait.moment === "open" ? "opening" : "push"} review of https://github.com/${repo}/pull/${number} at ${text(pr.head).slice(0, 12)} is still owed since its first attempt at ${wait.since.toISOString()}, longer than code review's own ${BOUND_MS / MIN} minutes. Its runs and their causes are on the code review page.`,
    });
  }
  for (const i of open) {
    if (!room()) return;
    if (!entryOf(cfg, i.repo)) continue;
    const row = rows.find((r) => text(r.repo) === i.repo && Number(r.number) === i.number) ?? (await ctx.db.query("select open, head from prs where repo = $1 and number = $2", [i.repo, i.number])).rows[0];
    const [head, ...since] = i.episode.split(":");
    const wait = looked.get(`${i.repo}#${i.number}`);
    // What was observed: the PR closed, moved to a new head, or the wait ended or started over. Nothing observed (a head whose
    // tier is not read yet): the incident stays open.
    const progress = !row || row.open !== true ? "its pull request closed"
      : text(row.head) !== head ? "its head moved on"
      : wait === undefined ? undefined
      : !wait || wait.moment !== i.moment ? `its ${i.moment} reviews are posted or no longer owed`
      : wait.since.toISOString() !== since.join(":") ? "its review wait started over"
      : undefined;
    if (progress) await ctx.host("incident.resolve", { cause: i.cause, episode: i.episode, evidence: `${i.repo}#${i.number}: ${progress}`.slice(0, 500) });
  }
}
