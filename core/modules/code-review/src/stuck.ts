// Code review's own waits past their bound, each its own incident for the fleet's settler (`incident.raise`, never critical): an
// open PR whose head still waits on its mandatory reviews (queued, running, being posted, or failing or refused and retried)
// longer than the module itself ever takes. One wait per head and moment, from its first attempt, so a retry, a resend or a
// refusal is the same stuck review. Cause `pr:<owner>/<repo>/<n>:review-<moment>`, episode `<head>:<wait start>`. Resolved
// only on observed progress: the PR closed, its head moved, or the head's reviews of that moment are all posted (or no longer
// owed). The kernel holds the open set (`incident.open`), so a restart reconciles against the rows and a replayed raise is a
// no-op. A repo no longer watched, or a head whose tier is not read yet, is not looked at: that is no observation.
import { text, type HostApi } from "@aidenhq/core-sdk";
import { entryOf, rowAuthorKind, sameCombo, tierOf, tierStamp, type Entry } from "./config.ts";
import { need } from "./coverage.ts";
import { hasRoom } from "./room.ts";
import { loadConfig } from "./settings.ts";
import { POST_CONFIRM_MS } from "./coverage.ts";
import { prRuns } from "./state.ts";

const MIN = 60_000;
/** The work pass runs after this one on the same tick (the kernel gives it 30 s): incidents take at most this long of it, so they never starve reviews. */
const STUCK_BUDGET_MS = 5_000;

/** A list started at a different place each minute, so a budget that runs out part way still reaches every entry over the ticks. */
const rotated = <T>(list: T[]): T[] => {
  const at = list.length ? Math.floor(Date.now() / MIN) % list.length : 0;
  return [...list.slice(at), ...list.slice(0, at)];
};
/** Past anything the module's own steps take: a start at the next pass, the check's 180-minute timeout, then the post's
 *  confirmation bound. A review still owed after that is stuck, whatever it is doing now. */
const BOUND_MS = 10 * MIN + 180 * MIN + POST_CONFIRM_MS;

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
  // Each owed review waits from its own first attempt since that reviewer's last review that posted (a recheck after it is a new
  // wait); a review another reviewer posted settles nothing here. The head waits from its oldest.
  const mine = runs.filter((r) => r.head === head && r.moment === n.moment && r.mandatory && r.kind !== "oneoff" && r.status !== "skipped");
  const starts = n.slots.filter((s) => s.state !== "covered" && s.state !== "waiting").flatMap((s) => {
    const same = mine.filter((r) => sameCombo(r, s.combo));
    const posted = Math.max(0, ...same.filter((r) => r.status === "done" && r.posted === "posted").map((r) => r.created));
    return same.filter((r) => r.created > posted).map((r) => r.created);
  });
  return starts.length ? { moment: n.moment, since: new Date(Math.min(...starts)) } : null;
}

const CAUSE = /^pr:([^/]+\/[^/]+)\/(\d+):review-([a-z]+)$/;

/** The kernel's open incidents of this module, as `{ cause, episode }`. */
function openOf(answer: unknown): { cause: string; episode: string }[] {
  const list = typeof answer === "object" && answer !== null && "open" in answer && Array.isArray(answer.open) ? answer.open : [];
  return list.flatMap((i: unknown) => (typeof i === "object" && i !== null && "cause" in i && "episode" in i && typeof i.cause === "string" && typeof i.episode === "string" ? [{ cause: i.cause, episode: i.episode }] : []));
}

/** Resolves each open incident whose progress the rows show, then raises each wait now past its bound. Run once a tick, within the
 *  room it leaves the work pass. Open incidents come first (a few, each a PR's own rows) and are left out of the scan, so neither a
 *  long backlog of stuck PRs nor an old incident held open starves the other. */
export async function stuckReviews(ctx: HostApi): Promise<void> {
  const inRoom = () => hasRoom(ctx);
  const stop = Date.now() + STUCK_BUDGET_MS;
  const room = () => inRoom() && Date.now() < stop;
  const cfg = await loadConfig(ctx);
  const open = openOf(await ctx.host("incident.open", {})).flatMap((i) => {
    const m = CAUSE.exec(i.cause);
    return m?.[1] && m[2] && m[3] ? [{ ...i, repo: m[1], number: Number(m[2]), moment: m[3] }] : [];
  });
  for (const i of rotated(open)) {
    if (!room()) return;
    const entry = entryOf(cfg, i.repo);
    if (!entry) continue;
    const row = (await ctx.db.query("select * from prs where repo = $1 and number = $2", [i.repo, i.number])).rows[0];
    const head = i.episode.split(":")[0];
    // What was observed: the PR closed, moved to a new head, or its reviews of the moment posted or no longer owed. Nothing observed (a head whose
    // tier is not read yet): the incident stays open.
    const closed = !row || row.open !== true;
    const moved = !closed && text(row.head) !== head;
    const wait = closed || moved ? null : await waitOf(ctx, entry, row);
    const progress = closed ? "its pull request closed"
      : moved ? "its head moved on"
      : wait === undefined ? undefined
      : !wait || wait.moment !== i.moment ? `its ${i.moment} reviews are posted or no longer owed`
      : undefined;
    if (progress) await ctx.host("incident.resolve", { cause: i.cause, episode: i.episode, evidence: `${i.repo}#${i.number}: ${progress}`.slice(0, 500) });
  }
  // PRs whose head has had a mandatory review owed longer than the bound, an attempt no later review of the same reviewer and moment
  // posted over (oldest first, as many as the room takes), and without an incident of their own open.
  const { rows } = await ctx.db.query(
    `select p.* from prs p join lateral (select min(r.created_at) as since from runs r where r.repo = p.repo and r.number = p.number and r.head = p.head and r.mandatory and r.kind <> 'oneoff'
       and not (r.status = 'done' and r.posted = 'posted') and r.status <> 'skipped'
       and not exists (select 1 from runs d where d.repo = r.repo and d.number = r.number and d.head = r.head and d.moment = r.moment and d.engine = r.engine and d.model = r.model and d.effort = r.effort
         and d.mandatory and d.status = 'done' and d.posted = 'posted' and d.created_at > r.created_at)) w on true
     where p.open and p.number > 0 and w.since < now() - make_interval(secs => $1) and not ((p.repo || '#' || p.number) = any($2::text[]))
     order by w.since`,
    [BOUND_MS / 1000, open.map((i) => `${i.repo}#${i.number}`)],
  );
  const now = Date.now();
  for (const pr of rotated(rows)) {
    if (!room()) return;
    const [repo, number] = [text(pr.repo), Number(pr.number)];
    const entry = entryOf(cfg, repo);
    if (!entry) continue;
    const wait = await waitOf(ctx, entry, pr);
    if (!wait || now - wait.since.getTime() <= BOUND_MS) continue;
    const cause = `pr:${repo}/${number}:review-${wait.moment}`;
    // The kernel takes no longer cause: said loudly, and the other PRs' incidents go on.
    if (cause.length > 160) {
      console.error(`code-review: ${repo}#${number}'s review is stuck but its incident name is too long for the kernel`);
      continue;
    }
    await ctx.host("incident.raise", {
      cause, episode: `${text(pr.head)}:${wait.since.toISOString()}`,
      title: `${repo}#${number}: code review owed past its bound`,
      body: `The mandatory ${wait.moment === "open" ? "opening" : "push"} review of https://github.com/${repo}/pull/${number} at ${text(pr.head).slice(0, 12)} is still owed since its first attempt at ${wait.since.toISOString()}, longer than code review's own ${BOUND_MS / MIN} minutes. Its runs and their causes are on the code review page.`,
    });
  }
}
