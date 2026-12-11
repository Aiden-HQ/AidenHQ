// The module's work queue: one `work` table holds everything the due pass owes (a PR to judge, a repo's open PRs to list, a merge
// group to check again, a kept dismissal to apply), with one claim and one backoff. The event handlers only record rows here and owe
// one `approval_carry.due`; the pass (`drain`) is what reads GitHub, starts the judge and owes the check runs.
import { backoff, text, z, type HostApi } from "@aidenhq/core-sdk";
import type { CallEffect } from "./checker.ts";
import * as gh from "./checker.ts";
import { finished } from "./judge.ts";
import { markWorkPass } from "./room.ts";
import { allRepos, readSetting, repoSetting } from "./settings.ts";
import { dismissNow, evaluate, groupCheck } from "./verdict.ts";

type Query = HostApi["db"]["query"];

export const DUE = "approval_carry.due";
export type Emit = { position: string; kind: "emit"; event: typeof DUE; body: Record<string, never> };
const due = (position: string): Emit => ({ position, kind: "emit", event: DUE, body: {} });

// A run claimed but never given its check (the worker stopped between the two) is failed after this long, and the next pass claims again.
const STRANDED = "15 minutes";
const BACKOFF = { firstMs: 5 * 60_000, maxMs: 6 * 3_600_000 };
const Snapshot = z.object({ at: z.string(), prs: z.array(z.object({ number: z.number(), head: z.string(), base_ref: z.string(), reviews: z.string() })) });

export type Work = { kind: "pr" | "listing" | "group" | "dismissal"; repo: string; number: number; key: string; data: Record<string, unknown>; tries: number };
const Row = z.object({ kind: z.enum(["pr", "listing", "group", "dismissal"]), repo: z.string(), number: z.coerce.number(), key: z.string(), data: z.record(z.string(), z.unknown()), tries: z.coerce.number() });

// What is claimable now: a group or a dismissal waits while the checker App is missing on its repo.
const CLAIMABLE = "next_at <= now() and (kind in ('pr', 'listing') or not exists (select 1 from needs_app n where n.repo = work.repo))";
// A PR's row is its current head's: work done for an older head must not touch a newer row.
const identity = (w: Work): [string, string, number, string, string | null] => [w.kind, w.repo, w.number, w.key, w.kind === "pr" ? text(w.data.head) : null];
const WHERE = "kind = $1 and repo = $2 and number = $3 and key = $4 and ($5::text is null or data->>'head' = $5)";

/** What the next due pass works on, in order: a PR to judge, a repo listing, a merge group, a kept dismissal. The same row is found again after a rollback, so a failed item is backed off by itself. */
export async function nextWork(q: Query): Promise<Work | undefined> {
  const r = (await q(`select kind, repo, number, key, data, tries from work where ${CLAIMABLE} order by case kind when 'pr' then 0 when 'listing' then 1 when 'group' then 2 else 3 end, next_at, repo, number, key limit 1`)).rows[0];
  return r ? Row.parse(r) : undefined;
}

/** Whether more work is due now: one more `approval_carry.due`. */
export async function moreDue(q: Query, position: string): Promise<Emit[]> {
  return (await q(`select 1 from work where ${CLAIMABLE} limit 1`)).rows.length ? [due(position)] : [];
}

/** The item a pass failed on waits: 5 minutes doubling to 6 hours (no attempt cap). A PR's next attempt starts a judge run again. */
export async function backOffWork(q: Query, w: Work): Promise<void> {
  await q(`update work set tries = tries + 1, next_at = now() + make_interval(secs => $6), data = case when kind = 'pr' then data || '{"rerun": true}' else data end where ${WHERE}`, [...identity(w), backoff(w.tries, BACKOFF) / 1000]);
}

/**
 * A cut item waits a minute: the pass ran out of its call's room, not the item's fault, so no try is counted and nothing is
 * logged as a failure. It must not stay ready, or every continuation would take the same oldest item and starve the rest;
 * the minute tick works it again once its wait ends.
 */
export async function deferWork(q: Query, w: Work): Promise<void> {
  await q(`update work set next_at = now() + interval '1 minute' where ${WHERE}`, identity(w));
}

const finishWork = (q: Query, w: Work) => q(`delete from work where ${WHERE}`, identity(w));

/**
 * One PR is due now, DB only (a handler's event: the due pass reads GitHub and starts the judge). `head` and `baseRef` come from
 * the event when it carries them, else what the row or the last judging kept; a new head starts the backoff over. `rerun: false`
 * shows a result already settled without starting another run first.
 */
async function markPrDue(q: Query, repo: string, number: number, o: { head?: string; baseRef?: string; rerun: boolean }): Promise<void> {
  const head = o.head || null, baseRef = o.baseRef || null;
  await q(
    `insert into work (kind, repo, number, data)
     select 'pr', $1::text, $2::int, jsonb_build_object('head', coalesce($3::text, s.head, ''), 'base_ref', coalesce($4::text, s.base_ref, ''), 'reviews', coalesce(s.reviews, ''), 'rerun', $5::boolean)
     from (select 1) one left join seen s on s.repo = $1::text and s.number = $2::int
     on conflict (kind, repo, number, key) do update set tries = case when $3::text is null or work.data->>'head' = $3::text then work.tries else 0 end,
       data = work.data || jsonb_build_object('rerun', $5::boolean) || case when $3::text is null then '{}'::jsonb else jsonb_build_object('head', $3::text) end
         || case when $4::text is null then '{}'::jsonb else jsonb_build_object('base_ref', $4::text) end,
       next_at = now()`,
    [repo, number, head, baseRef, o.rerun],
  );
}

/** A PR's event owes its judging: it is marked due and one `approval_carry.due` is owed (nothing for a repo that is not enabled). */
export async function owe(ctx: HostApi, repo: string, number: number, position: string, o: { head?: string; baseRef?: string; rerun: boolean }): Promise<Emit[]> {
  if (!repoSetting((await readSetting(ctx)).value, repo)?.enabled) return [];
  await markPrDue(ctx.db.query, repo, number, o);
  return [due(position)];
}

/** `check.finished`, DB only: the rating this module's run for that check is settled from the kernel's record, then its PR is due now (judged from live facts by the due pass, showing the result without starting another run). */
export async function settle(ctx: HostApi, check: string, position: string): Promise<Emit[]> {
  const row = (await ctx.db.query("select id, repo, number, head, check_hash from ratings where check_id = $1 and state = 'running'", [check])).rows[0];
  if (!row) return [];
  await finished(ctx, Number(row.id), check, text(row.check_hash), { repo: text(row.repo), head: text(row.head) });
  return owe(ctx, text(row.repo), Number(row.number), position, { rerun: false });
}

/**
 * The queue's commit as the feed reported it, DB only: recorded active, due now with its members (each judged from live facts first
 * by the due pass, which works PRs before groups), and `record` (the checker App is missing) only notes it, as `markRepoDue` asks again once the App works.
 */
export async function groupRequested(ctx: HostApi, repo: string, d: { head: string; base_ref: string; prs: { number: number; head: string }[] }, position: string, record = false): Promise<Emit[]> {
  const set = repoSetting((await readSetting(ctx)).value, repo);
  if (!set?.enabled) return [];
  const q = ctx.db.query;
  await q(
    `insert into groups (group_sha, repo, base_ref, prs) values ($1, $2, $3, $4)
     on conflict (group_sha) do update set prs = excluded.prs, base_ref = excluded.base_ref, active = true`,
    [d.head, repo, d.base_ref, JSON.stringify(d.prs)],
  );
  if (record) return [];
  await q("insert into work (kind, repo, key) values ('group', $1, $2) on conflict (kind, repo, number, key) do update set next_at = now()", [repo, d.head]);
  for (const m of d.prs) await markPrDue(q, repo, m.number, { head: m.head, rerun: false });
  return [due(position)];
}

/** The dismissal a person or Ship asked for is kept as asked: the due pass applies it (its PR judged first), or it waits while the checker App is gone. */
export async function keepDismissal(q: Query, repo: string, number: number, head: string, reviewIds: number[]): Promise<void> {
  await q(
    `insert into work (kind, repo, number, key, data) values ('dismissal', $1, $2, $3, jsonb_build_object('review_ids', $4::jsonb))
     on conflict (kind, repo, number, key) do update set next_at = now(),
       data = jsonb_build_object('review_ids', (select jsonb_agg(distinct v order by v) from jsonb_array_elements((work.data->'review_ids') || (excluded.data->'review_ids')) v))`,
    [repo, number, head, JSON.stringify(reviewIds)],
  );
}

/**
 * A `github.pr_state` snapshot of one repo, DB only: judge runs that ended without an event are settled from the kernel's
 * record and runs never started are let go; each open PR that drifted from what was last judged (head, target, reviews),
 * has no verdict, or sits pending or in an outage is marked due (a PR keeps its backoff while its head stays); due rows of
 * closed PRs go. One `approval_carry.due` is owed when any row is due by the snapshot's time.
 */
export async function snapshot(ctx: HostApi, repo: string, data: unknown, position: string): Promise<Emit[]> {
  if (!repoSetting((await readSetting(ctx)).value, repo)?.enabled) return [];
  const s = Snapshot.safeParse(data);
  if (!s.success) throw new Error(`approval-carry: a github.pr_state it can't read: ${s.error.issues[0]?.message ?? "invalid"}`);
  const q = ctx.db.query;
  await q(`update ratings set state = 'failed', result = '{"kind":"error","why":"the judge run was never started"}' where repo = $1 and state = 'running' and check_id is null and at < now() - interval '${STRANDED}'`, [repo]);
  const settled = new Set<number>();
  for (const r of (await q("select id, number, head, check_id, check_hash from ratings where repo = $1 and state = 'running' and check_id is not null", [repo])).rows) {
    // A check still launching or running has no receipt yet: its own `check.finished` settles it.
    const view = z.object({ state: z.string() }).safeParse(await ctx.host("checks.result", { id: text(r.check_id) }));
    if (!view.success || view.data.state !== "exited") continue;
    await finished(ctx, Number(r.id), text(r.check_id), text(r.check_hash), { repo, head: text(r.head) });
    settled.add(Number(r.number));
  }
  await q("delete from work where kind = 'pr' and repo = $1 and not (number = any($2))", [repo, s.data.prs.map((p) => p.number)]);
  const seen = new Map((await q("select number, head, base_ref, reviews from seen where repo = $1", [repo])).rows.map((r) => [Number(r.number), r]));
  const latest = new Map((await q("select distinct on (number) number, head, reason from verdicts where repo = $1 order by number, at desc", [repo])).rows.map((r) => [Number(r.number), r]));
  for (const p of s.data.prs) {
    const was = seen.get(p.number);
    const v = latest.get(p.number);
    const drift = !was || was.head !== p.head || was.base_ref !== p.base_ref || was.reviews !== p.reviews;
    const waiting = !v || v.head !== p.head || v.reason === "pending" || v.reason === "outage";
    if (!drift && !waiting && !settled.has(p.number)) continue;
    await q(
      `insert into work (kind, repo, number, data, next_at) values ('pr', $1, $2, jsonb_build_object('head', $3::text, 'base_ref', $4::text, 'reviews', $5::text, 'rerun', true), $6)
       on conflict (kind, repo, number, key) do update set
         tries = case when work.data->>'head' = excluded.data->>'head' then work.tries else 0 end,
         next_at = case when work.data->>'head' = excluded.data->>'head' then work.next_at else excluded.next_at end,
         data = work.data || jsonb_build_object('head', excluded.data->'head', 'base_ref', excluded.data->'base_ref', 'reviews', excluded.data->'reviews')`,
      [repo, p.number, p.head, p.base_ref, p.reviews, s.data.at],
    );
  }
  // A result settled here is shown at once (its PR due now, whatever backoff it had), and without starting another run first.
  if (settled.size) await q(`update work set next_at = least(next_at, $3), data = data || '{"rerun": false}' where kind = 'pr' and repo = $1 and number = any($2)`, [repo, [...settled], s.data.at]);
  const owed = (await q("select 1 from work where kind = 'pr' and repo = $1 and next_at <= $2 limit 1", [repo, s.data.at])).rows.length > 0 || (await q(`select 1 from work where ${CLAIMABLE} limit 1`)).rows.length > 0;
  return owed ? [due(position)] : [];
}

/**
 * Records what a repo's open PRs owe, DB only: each is due now, keyed (repo, number) with its head (a head already due keeps its
 * tries), and due rows of PRs no longer open go. Its active merge groups and kept dismissals are due too. Nothing is judged here.
 */
async function markRepoDue(q: Query, repo: string, prs: { number: number; head: string }[]): Promise<void> {
  await q("delete from work where kind = 'pr' and repo = $1 and not (number = any($2))", [repo, prs.map((p) => p.number)]);
  if (prs.length)
    await q(
      `insert into work (kind, repo, number, data)
       select 'pr', $1, t.n, jsonb_build_object('head', t.h, 'base_ref', coalesce(s.base_ref, ''), 'reviews', coalesce(s.reviews, ''), 'rerun', true)
       from unnest($2::int[], $3::text[]) as t(n, h) left join seen s on s.repo = $1 and s.number = t.n
       on conflict (kind, repo, number, key) do update set tries = case when work.data->>'head' = excluded.data->>'head' then work.tries else 0 end,
         data = work.data || jsonb_build_object('head', excluded.data->'head'), next_at = least(work.next_at, now())`,
      [repo, prs.map((p) => p.number), prs.map((p) => p.head)],
    );
  await q("insert into work (kind, repo, key) select 'group', repo, group_sha from groups where active and repo = $1 on conflict do nothing", [repo]);
  await q("update work set next_at = least(next_at, now()) where kind = 'dismissal' and repo = $1", [repo]);
}

/** A change to the module's setting: each enabled repo's open PRs are listed again (reads only), so switching a repo on never leaves a PR waiting at "Expected". */
export async function relist(ctx: HostApi, position: string): Promise<Emit[]> {
  const enabled = Object.entries(allRepos((await readSetting(ctx)).value)).filter(([, s]) => s.enabled).map(([repo]) => repo);
  await ctx.db.query("delete from needs_app where not (repo = any($1))", [enabled]);
  await ctx.db.query("insert into work (kind, repo) select 'listing', unnest($1::text[]) on conflict do nothing", [enabled]);
  return enabled.length ? [due(position)] : [];
}

/** A repo waiting for the checker App is looked at again once its `retry_at` passes (the slow re-check; no install event reaches the module). */
export async function retryApps(q: Query): Promise<void> {
  await q("insert into work (kind, repo) select 'listing', repo from needs_app where retry_at <= now() on conflict do nothing");
}

/** Whether the checker App is known to be missing on this repo (a listing found it so and has not yet seen it work). */
export async function waitingForApp(q: Query, repo: string): Promise<boolean> {
  return (await q("select 1 from needs_app where repo = $1", [repo])).rows.length > 0;
}

/** Records the checker App missing on `repo`: its due work is dropped, events for it are skipped, and it is looked at again in an hour. */
export async function needApp(q: Query, repo: string): Promise<void> {
  await q("insert into needs_app (repo, retry_at) values ($1, now() + interval '1 hour') on conflict (repo) do update set retry_at = excluded.retry_at", [repo]);
  await q("delete from work where repo = $1 and kind in ('pr', 'listing', 'group')", [repo]);
}

/**
 * `approval_carry.due`: one claimed item, in the caller's transaction with the effects it owes, so a stored verdict never outlives a
 * lost check post. The oldest due PR is judged by its full binding (a verdict still pending or in an outage waits longer; any other
 * is done, its facts kept in `seen`); with no PR due, a repo's open PRs are listed, one merge group is checked again, or one kept
 * dismissal applied (its PR judged first). A judging that throws (GitHub, or a database error that aborts the transaction) is the
 * caller's to back off after the rollback.
 */
export async function drain(ctx: HostApi, position: string, w: Work): Promise<(CallEffect | Emit)[]> {
  markWorkPass(ctx);
  const q = ctx.db.query;
  if (w.kind === "listing") {
    // A repo switched off since is nothing to list. A read that fails throws: the caller backs the listing off.
    if (repoSetting((await readSetting(ctx)).value, w.repo)?.enabled) {
      await markRepoDue(q, w.repo, await gh.openPrs(ctx, w.repo));
      await q("delete from needs_app where repo = $1", [w.repo]);
    }
    await finishWork(q, w);
    return moreDue(q, position);
  }
  if (w.kind === "group") {
    const group = (await q("select prs from groups where group_sha = $1 and active", [w.key])).rows[0];
    const out = group ? await groupCheck(ctx, { group_sha: w.key, repo: w.repo, prs: group.prs }, position) : [];
    await finishWork(q, w);
    return [...out, ...(await moreDue(q, position))];
  }
  if (w.kind === "dismissal") {
    const out = await evaluate(ctx, w.repo, w.number, position, false);
    // A verdict still pending (a judge run going, or an outage) decides nothing yet: the ask is kept and looked at again later.
    const v = (await q("select reason from verdicts where repo = $1 and number = $2 order by at desc limit 1", [w.repo, w.number])).rows[0];
    if (v?.reason === "pending" || v?.reason === "outage") {
      await backOffWork(q, w);
      return out;
    }
    out.push(...(await dismissNow(ctx, w.repo, w.number, w.key, z.array(z.coerce.number()).parse(w.data.review_ids), position)));
    await finishWork(q, w);
    return [...out, ...(await moreDue(q, position))];
  }
  const head = text(w.data.head);
  // A repo switched off after its PRs were queued has nothing to judge: its rows go.
  if (!repoSetting((await readSetting(ctx)).value, w.repo)?.enabled) {
    await q("delete from work where kind = 'pr' and repo = $1", [w.repo]);
    return moreDue(q, position);
  }
  const out: (CallEffect | Emit)[] = await evaluate(ctx, w.repo, w.number, position, w.data.rerun === true);
  const v = (await q("select reason from verdicts where repo = $1 and number = $2 order by at desc limit 1", [w.repo, w.number])).rows[0];
  if (v !== undefined && v.reason !== "pending" && v.reason !== "outage") {
    await q("insert into seen (repo, number, head, base_ref, reviews) values ($1, $2, $3, $4, $5) on conflict (repo, number) do update set head = excluded.head, base_ref = excluded.base_ref, reviews = excluded.reviews", [w.repo, w.number, head, text(w.data.base_ref), text(w.data.reviews)]);
    await finishWork(q, w);
  } else await backOffWork(q, w);
  return [...out, ...(await moreDue(q, position))];
}
