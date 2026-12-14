// The event path: each delivered PR event, GitHub's snapshot of the open PRs and a head's verdict change are recorded as the PR's row
// and a due mark, database work only; the work pass (work.ts) does the reads and host calls.
import { deliverBatch, isMap, text, z, type HostApi } from "@aidenhq/core-sdk";
import { awaitsAdd, entryOf, type Entry } from "./config.ts";
import { loadConfig } from "./settings.ts";
import { CONTEXT, isCall, type CallEffect } from "./status.ts";
import { wake, type Emit } from "./delivery.ts";
import { forgetUnposted, markDue, type Ref, type Tx } from "./state.ts";
import { authorFacts, liveFacts, prOf, type Pr } from "./classify.ts";

const OPENS = new Set(["pull_request.opened", "pull_request.ready_for_review", "pull_request.reopened"]);

const COMMENTS = new Set(["issue_comment.created", "pull_request_review_comment.created"]);

const KINDS = new Set([...OPENS, ...COMMENTS, "pull_request.synchronize", "pull_request.edited", "pull_request.converted_to_draft", "pull_request.closed"]);

export type Effect = { position: string; kind: "create_task"; agent: string; title: string; body: string; markers: string[] };

export type Delivered = { position: string; kind: string; body: unknown };

const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.kind === "string";

/** The PR closed or merged: its automatic reviews still queued or running are skipped (never posted, their boxes stopped). A one-off review of a PR keeps running: it is asked for by name, and may review a merged PR. A PR reopened is reviewed afresh. */
async function closeRuns(tx: Tx, p: Pr): Promise<void> {
  await tx.query(
    `with skipped as (update runs set status = 'skipped', why = $3, ended_at = now() where repo = $1 and number = $2 and kind <> 'oneoff' and status in ('queued', 'running') returning check_id),
     boxes as (insert into stops (check_id) select check_id from skipped where check_id is not null on conflict do nothing)
     delete from due where repo = $1 and number = $2`,
    [p.repo, p.number, `the PR was ${p.merged ? "merged" : "closed"}`],
  );
}

/** The PR's title and description as the opening event carries them (the feed's text; other events carry the title alone). */
const intentOf = (e: Delivered): string | null => (e.kind === "pull_request.opened" && isMap(e.body) && typeof e.body.text === "string" ? e.body.text.slice(0, 4000) : null);

/**
 * The event path: the PR's row, a close's skipped runs, and the PR marked due for the work pass (`reviewDue`). One statement for
 * an ordinary event: the row before and after, the queued reviews of an older head skipped, and the due mark.
 */
async function queue(tx: Tx, entry: Entry | undefined, e: Delivered, overtaken: boolean, authorAt: string, stateAt: string | null): Promise<{ retargeted: boolean; authorChanged: boolean }> {
  const p = prOf(e.body, e.kind);
  // A re-judged author re-reads the tier at this head, so the head's old success must not stand until it does.
  const authorChanged = e.kind === "pull_request.edited" && isMap(e.body) && isMap(e.body.data) && e.body.data.changed === "author";
  if (p && !entry && e.kind === "pull_request.closed") await closeRuns(tx, p);
  if (!p || !entry) return { retargeted: false, authorChanged: false };
  // An event logged before the live read that last wrote the row tells of an older GitHub: only an opening's words are kept.
  const was = (await tx.query("select state_pos, association, own, author_pos from prs where repo = $1 and number = $2 for update", [p.repo, p.number])).rows[0];
  if (stateAt === null && was?.state_pos !== null && was?.state_pos !== undefined && BigInt(String(was.state_pos)) > BigInt(e.position)) {
    const words = intentOf(e);
    if (words) await tx.query("update prs set intent = coalesce(intent, $3) where repo = $1 and number = $2", [p.repo, p.number, words]);
    // Its author judgement is still the feed's word, kept when newer than the row's (a live read has none of its own); a
    // changed one re-reads the tier.
    if (was.author_pos === null || BigInt(String(was.author_pos)) < BigInt(authorAt)) {
      await tx.query("update prs set association = $3, own = $4, author_pos = $5::bigint where repo = $1 and number = $2", [p.repo, p.number, p.association, p.own, authorAt]);
      if (was.association !== p.association || was.own !== p.own) await markDue(tx, p);
    }
    return { retargeted: false, authorChanged: false };
  }
  // A PR reopened at the head its close cut short gets those reviews again; the findings their cut-short attempt filed never reached the PR.
  if (e.kind === "pull_request.reopened") {
    const revived = await tx.query("update runs set status = 'queued', why = null, check_id = null, check_hash = null, receipt = null, posted = null, partial = null, post_position = null, post_claimed_at = null, cause_position = null, started_at = null, ended_at = null, created_at = now() where repo = $1 and number = $2 and head = $3 and kind <> 'oneoff' and status = 'skipped' and why in ('the PR was closed', 'the PR was merged') returning id", [p.repo, p.number, p.head]);
    for (const r of revived.rows) await forgetUnposted(tx, text(r.id));
  }
  const closed = e.kind === "pull_request.closed" || !p.open;
  const done = await tx.query(
    `with before as (select head, base_ref from prs where repo = $1 and number = $2),
     up as (
       insert into prs (repo, number, head, base_ref, draft, fork, author, association, own, open, merged, base_sha, intent, author_pos, state_pos) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $15::bigint, $16::bigint)
       on conflict (repo, number) do update set state_pos = coalesce(excluded.state_pos, prs.state_pos), head = excluded.head, base_ref = excluded.base_ref, draft = excluded.draft, fork = excluded.fork, author = excluded.author,
         -- The author's kind is the feed's judgement, kept from the newest word on it by log position (an edge or a snapshot).
         association = case when prs.author_pos > excluded.author_pos then prs.association else excluded.association end,
         own = case when prs.author_pos > excluded.author_pos then prs.own else excluded.own end, author_pos = greatest(prs.author_pos, excluded.author_pos), open = excluded.open, merged = excluded.merged, base_sha = coalesce(excluded.base_sha, prs.base_sha),
         intent = coalesce(excluded.intent, prs.intent), updated_at = now(),
         -- A retarget at the same head reads the tier again: until the pass does, the gate waits on no tier.
         tier_head = case when prs.head = excluded.head and prs.base_ref <> '' and prs.base_ref <> excluded.base_ref then null else prs.tier_head end
       returning 1),
     -- A new head's reviews of older heads never post (GitHub takes a review only at the PR's current head): queued and running
     -- ones are skipped and their boxes stopped.
     skipped as (
       update runs set status = 'skipped', ended_at = now(), why = case when status = 'queued' then 'superseded: a newer push' else 'superseded: a newer head is being reviewed' end
       where $14 and repo = $1 and number = $2 and head <> $3 and kind <> 'oneoff' and status in ('queued', 'running') and exists (select 1 from before b where b.head <> $3)
       returning check_id),
     boxes as (insert into stops (check_id) select check_id from skipped where check_id is not null on conflict do nothing),
     -- Several events before the pass are one: the PR at its newest head. A retarget at the same head may read the tier's base
     -- rules differently.
     marked as (
       insert into due (repo, number, retargeted)
       select $1, $2, coalesce((select b.head = $3 and b.base_ref <> '' and b.base_ref <> $4 from before b), false)
       where $14
       -- An event logged after the snapshot that marked the drift brings newer facts than it: no live read is owed.
       on conflict (repo, number) do update set retargeted = due.retargeted or excluded.retargeted, ready_at = least(due.ready_at, now()),
         drift = due.drift and coalesce(due.drift_pos >= $17::bigint, true)
       returning 1)
     select coalesce((select b.head = $3 and b.base_ref <> '' and b.base_ref <> $4 from before b), false) as retargeted`,
    // A head the batch's later event has already replaced is neither classified nor reviewed: the later event is the PR's head.
    [p.repo, p.number, p.head, p.base_ref, p.draft, p.fork, p.author, p.association, p.own, p.open, p.merged, p.base, intentOf(e), !closed && !overtaken, authorAt, stateAt, e.position],
  );
  if (closed) await closeRuns(tx, p);
  // Only a retarget marked due gets a pending status: an overtaken head is never classified again, so it is left as it is.
  return { retargeted: !closed && !overtaken && done.rows[0]?.retargeted === true, authorChanged: authorChanged && !closed && !overtaken };
}

export const asEffect = (x: unknown): (Effect | CallEffect)[] =>
  isCall(x) ? [x] : asWork(x);

const asWork = (x: unknown): Effect[] =>
  isMap(x) && x.kind === "create_task" && typeof x.position === "string" && typeof x.agent === "string" && typeof x.title === "string" && typeof x.body === "string" && Array.isArray(x.markers)
    ? [{ position: x.position, kind: "create_task", agent: x.agent, title: x.title, body: x.body, markers: x.markers.filter((m): m is string => typeof m === "string") }]
    : [];

/**
 * The PR's rows, marked due for the work pass (which sets the head's status once it has done the PR's work). A retarget or a
 * re-judged author clears the head's tier: what its pending status should say is returned, so an earlier success never stands
 * while the pass reads the stricter tier. An event delivery records it (`owe`) for the pass; it files no call.
 */
export async function onEvent(tx: Tx, entry: Entry | undefined, e: Delivered, overtaken: boolean, live?: { authorAt: string; stateAt: string }): Promise<{ at: Ref & { head: string }; pending: string } | undefined> {
  const { retargeted, authorChanged } = await queue(tx, entry, e, overtaken, live?.authorAt ?? e.position, live?.stateAt ?? null);
  const p = prOf(e.body, e.kind);
  if (!p || !(retargeted || authorChanged)) return undefined;
  return { at: p, pending: retargeted ? PENDING_BASE : PENDING_AUTHOR };
}

const PENDING_BASE = "code review is reading the risk tier for the new base";

const PENDING_AUTHOR = "code review is reading the risk tier for the new author";

/** What a head's status owes the work pass: a pending state (a retarget or author change), and/or the head's verdict written again. One row per PR head. */
export async function owe(tx: Tx, at: Ref & { head: string }, what: { pending?: string; verdict?: true }): Promise<void> {
  await tx.query(
    `insert into owed_status (repo, number, head, pending, verdict) values ($1, $2, $3, $4, $5)
     on conflict (repo, number, head) do update set pending = coalesce(excluded.pending, owed_status.pending), verdict = owed_status.verdict or excluded.verdict`,
    [at.repo, at.number, at.head, what.pending ?? null, what.verdict === true],
  );
}

/** Whether a later event of the batch moves the same PR to another head: the diff read for this one is then the later head's, and this head is never reviewed. */
function overtaken(events: Delivered[], e: Delivered): boolean {
  const now = prOf(e.body, e.kind);
  return events.slice(events.indexOf(e) + 1).some((later) => {
    const p = prOf(later.body, later.kind);
    return p !== undefined && now !== undefined && p.repo === now.repo && p.number === now.number && p.head !== now.head;
  });
}

const STATUS_DRIFT = "its status is not the one set";

const Snapshot = z.object({
  position: z.string(),
  body: z.object({
    resource: z.string(),
    data: z.object({
      fingerprint: z.string(),
      prs: z.array(z.object({ number: z.number().int(), head: z.string(), base_ref: z.string(), draft: z.boolean(), fork: z.boolean(), author: z.string(), author_kind: z.string(), statuses: z.record(z.string(), z.string()) }).loose()),
    }).loose(),
  }).loose(),
}).loose();

/**
 * `github.pr_state`, the feed's snapshot of every open PR of a repo (DB only, no GitHub read). It only marks PRs due: a PR
 * whose row it shows drifted is marked `drift`, and the work pass reads it live before reconciling (`readDrift`), so a stale
 * snapshot never writes a row. Drift: a PR with no row, a row closed here or still open but gone from the snapshot, another
 * head, draft, base or author, or this module's status at the head not the state it last set. A snapshot at or before the
 * last one taken (a replay) is skipped; one that drifts nothing and repeats the last fingerprint writes nothing.
 */
async function onState(tx: Tx, cfg: Awaited<ReturnType<typeof loadConfig>>, raw: unknown): Promise<void> {
  const p = Snapshot.safeParse(raw);
  if (!p.success) throw new Error(`code-review: a github.pr_state it can't read: ${p.error.issues[0]?.message ?? "invalid"}`);
  const repo = p.data.body.resource.toLowerCase();
  const s = p.data.body.data;
  if (!entryOf(cfg, repo)) {
    for (const pr of s.prs) if (awaitsAdd(cfg, repo)) await markUnlisted(tx, { repo, number: pr.number, author_kind: pr.author_kind }, p.data.position);
    return;
  }
  const prior = (await tx.query("select position, fingerprint from snapshots where repo = $1 for update", [repo])).rows[0];
  if (prior && BigInt(String(prior.position)) >= BigInt(p.data.position)) return;
  const prs = s.prs.map((pr) => ({ number: pr.number, head: pr.head, base_ref: pr.base_ref, draft: pr.draft, fork: pr.fork, author: pr.author, kind: pr.author_kind, ...authorFacts(pr.author_kind, pr.fork), status: pr.statuses[CONTEXT] ?? null }));
  // A snapshot that changed is the feed's newest word on each listed author it agrees with: recorded on those rows, so an older
  // event's other word never undoes it. Before any due mark, in the event path's lock order (the PR's row, then its due row);
  // a heartbeat repeating the last fingerprint writes nothing.
  if (prior?.fingerprint !== s.fingerprint) {
    await tx.query(
      `update prs p set author_pos = $3::bigint from jsonb_to_recordset($2::jsonb) as s(number integer, association text, own boolean)
       where p.repo = $1 and p.number = s.number and p.association = s.association and p.own = s.own and (p.author_pos is null or p.author_pos < $3::bigint)`,
      [repo, JSON.stringify(prs), p.data.position],
    );
  }
  const { rows } = await tx.query(
    `with s as (select * from jsonb_to_recordset($2::jsonb) as x(number integer, head text, base_ref text, draft boolean, fork boolean, author text, kind text, association text, own boolean, status text)),
     d as (
       select s.number, s.kind, case
         when p.number is null then 'not seen'
         when not p.open then 'closed here, open on GitHub'
         when p.head <> s.head then 'another head'
         when p.draft <> s.draft then 'draft changed'
         when p.base_ref <> s.base_ref then 'another base'
         when p.fork <> s.fork or p.author <> s.author then 'author changed'
         -- The feed's judgement of the author, when it is newer than the one the row holds.
         when (p.association <> s.association or p.own <> s.own) and (p.author_pos is null or p.author_pos < $3::bigint) then 'author re-judged'
         -- Only a head no other open PR shares: GitHub keeps one status per commit, and two PRs' verdicts would undo each other.
         when ss.head = s.head and ss.state is distinct from s.status
           and not exists (select 1 from prs o where o.repo = p.repo and o.open and o.number <> p.number and o.head = p.head) then '${STATUS_DRIFT}'
       end as why
       from s left join prs p on p.repo = $1 and p.number = s.number left join status_set ss on ss.repo = $1 and ss.number = s.number
       union all
       select p.number, null, 'no longer open' from prs p where p.repo = $1 and p.open and p.number > 0 and not exists (select 1 from s where s.number = p.number)),
     -- The snapshot's judgement of each marked PR's author goes with the mark: the live read gives none (driftEvent).
     marked as (
       -- A status not the one set needs no live read: the ordinary pass sets it again.
       insert into due (repo, number, drift, drift_pos, author_kind, author_pos) select $1, number, why <> '${STATUS_DRIFT}', $3::bigint, kind, case when kind is null then null else $3::bigint end from d where why is not null
       on conflict (repo, number) do update set drift = due.drift or excluded.drift, drift_pos = greatest(due.drift_pos, excluded.drift_pos), ready_at = least(due.ready_at, now()),
         author_kind = case when due.author_pos > excluded.author_pos or excluded.author_pos is null then due.author_kind else excluded.author_kind end,
         author_pos = greatest(due.author_pos, excluded.author_pos)
       returning number)
     select d.number, d.why from d join marked m on m.number = d.number order by d.number`,
    [repo, JSON.stringify(prs), p.data.position],
  );
  // Each mark is said, so a feed whose edges keep missing what its snapshot shows is visible.
  for (const r of rows) console.log(`code-review: github.pr_state made ${repo}#${Number(r.number)} due: ${text(r.why)}`);
  if (rows.length || prior?.fingerprint !== s.fingerprint) {
    await tx.query("insert into snapshots (repo, position, fingerprint) values ($1, $2, $3) on conflict (repo) do update set position = excluded.position, fingerprint = excluded.fingerprint", [repo, p.data.position, s.fingerprint]);
  }
}

/** The author kind a row's facts name (authorFacts' inverse; an agent's fork reads as outside, the same facts). */
const rowKind = (r: Record<string, unknown>) => (r.own === true ? "agent" : r.association === "MEMBER" ? "owner" : "outside");

/**
 * A drifted PR read live (github `pr_facts`; a failed read fails the item, which waits a minute) and compared with its row:
 * the edge event it missed, carrying the live facts, or undefined when the row already agrees. The author's kind is the
 * feed's judgement: the snapshot's when it is newer than the row's (`authorAt`, its log position), else the row's.
 */
export async function driftEvent(ctx: HostApi, key: [string, number], row: Record<string, unknown> | undefined, d: Record<string, unknown>, position: string): Promise<{ event: Delivered; authorAt: string } | undefined> {
  const live = await liveFacts(ctx, key[0], key[1]);
  const open = live.state === "OPEN";
  const snapshot = typeof d.author_kind === "string" && d.author_pos !== null && d.author_pos !== undefined && (!row || row.author_pos === null || BigInt(String(row.author_pos)) < BigInt(String(d.author_pos)));
  const kind = snapshot ? text(d.author_kind) : row ? rowKind(row) : "outside";
  const facts = authorFacts(kind, live.fork);
  const authorMoved = row !== undefined && (row.association !== facts.association || row.own !== facts.own);
  const factsMoved = row !== undefined && (row.fork !== live.fork || row.author !== live.author);
  // A PR never seen and already closed gets its row as closed, so what waits on it (a command) settles.
  const event = !row ? (open ? "pull_request.opened" : "pull_request.closed")
    : !open ? (row.open === true || row.merged !== live.merged ? "pull_request.closed" : undefined)
    : row.open !== true ? "pull_request.reopened"
    : row.head !== live.head ? "pull_request.synchronize"
    : row.draft === true && !live.draft ? "pull_request.ready_for_review"
    : row.draft !== true && live.draft ? "pull_request.converted_to_draft"
    : row.base_ref !== live.base_ref || authorMoved || factsMoved ? "pull_request.edited"
    : undefined;
  if (!event) return undefined;
  const data = { number: key[1], head: live.head, base: live.base, base_ref: live.base_ref, draft: live.draft, fork: live.fork, author_kind: kind, merged: live.merged, ...(event === "pull_request.edited" && authorMoved && row?.base_ref === live.base_ref ? { changed: "author" } : {}) };
  return { event: { position, kind: event, body: { resource: key[0], author: live.author, data } }, authorAt: snapshot ? String(d.author_pos) : String(row?.author_pos ?? 0) };
}

/**
 * A PR of a fleet-org repo the setting doesn't name yet: marked due to be read live, as a snapshot's drift is, and the work pass
 * adds the repo to the setting before it claims the mark (`addFleetRepos`), so the PR is reviewed from that read.
 */
async function markUnlisted(tx: Tx, pr: { repo: string; number: number; author_kind: string }, position: string): Promise<void> {
  await tx.query(
    `insert into due (repo, number, drift, drift_pos, author_kind, author_pos) values ($1, $2, true, $3::bigint, nullif($4, ''), case when $4 = '' then null else $3::bigint end)
     on conflict (repo, number) do update set drift = true, drift_pos = greatest(due.drift_pos, excluded.drift_pos), ready_at = least(due.ready_at, now()),
       author_kind = case when due.author_pos > excluded.author_pos or excluded.author_pos is null then due.author_kind else excluded.author_kind end,
       author_pos = greatest(due.author_pos, excluded.author_pos)`,
    [pr.repo, pr.number, position, pr.author_kind],
  );
}

/** The state-only subscription: each snapshot in one transaction, then the work pass asked for when a PR is due. */
export async function onPrState(input: unknown, ctx: HostApi): Promise<Emit[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const cfg = await loadConfig(ctx);
  await ctx.db.tx(async (tx) => {
    for (const e of events) await onState(tx, cfg, e);
  });
  return wake(ctx, events.at(-1)?.position);
}

export async function onPullRequest(input: unknown, ctx: HostApi): Promise<(Effect | Emit)[]> {
  const delivered = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const events = delivered.filter((e) => KINDS.has(e.kind));
  const cfg = await loadConfig(ctx);
  // Database work only: each event records what changed and what is due, and the work pass (`work`) does the reads and host calls.
  const stored = (effects: unknown) => (Array.isArray(effects) ? effects.flatMap(asWork) : []);
  const out = await deliverBatch(ctx, events, stored, async (e, tx): Promise<Effect[]> => {
    const repo = COMMENTS.has(e.kind) ? (isMap(e.body) ? text(e.body.resource).toLowerCase() : "") : prOf(e.body, e.kind)?.repo;
    const entry = entryOf(cfg, repo ?? "");
    const pr = COMMENTS.has(e.kind) ? undefined : prOf(e.body, e.kind);
    if (!entry && pr && awaitsAdd(cfg, pr.repo)) {
      await markUnlisted(tx, { repo: pr.repo, number: pr.number, author_kind: isMap(e.body) && isMap(e.body.data) ? text(e.body.data.author_kind) : "" }, e.position);
      return [];
    }
    if (!COMMENTS.has(e.kind)) {
      const clears = await onEvent(tx, entry, e, overtaken(events, e));
      if (clears) await owe(tx, clears.at, { pending: clears.pending });
      return [];
    }
    // A comment on a watched repo is handled by the work pass, in log order: an answer or `aiden review` may read GitHub.
    // A fleet-org repo not added yet is added by the work pass before it reads the inbox.
    if ((entry && entry.repo === repo) || (!entry && awaitsAdd(cfg, repo ?? ""))) await tx.query("insert into inbox (position, kind, body) values ($1, $2, $3) on conflict do nothing", [e.position, e.kind, JSON.stringify(e.body)]);
    return [];
  });
  return [...out, ...(await wake(ctx, delivered.at(-1)?.position))];
}

/** A head's verdict may have changed (an answer, a dismissal, a tool's ask): the head owes its status and its PR is marked due, and the work pass writes the status and reconciles. A tool's `code-review.due` (no head) only wakes the work pass. */
export async function onHeadChanged(input: unknown, ctx: HostApi): Promise<(Effect | Emit)[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isMap) : [];
  const heads = events.flatMap((e) => (text(e.position) && isMap(e.body) && isMap(e.body.data) && typeof e.body.data.number === "number" ? [{ position: text(e.position), data: e.body.data }] : []));
  await deliverBatch(ctx, heads, () => [], async ({ data }, tx) => {
    const at = { repo: text(data.repo).toLowerCase(), number: Number(data.number), head: text(data.head) };
    await markDue(tx, at);
    await owe(tx, at, { verdict: true });
    return [];
  });
  return wake(ctx, text(events.at(-1)?.position) || undefined);
}
