// The shell around decide.ts: read a PR's facts through `github_checker`, record each approval's baseline once, start the judge
// check where an approval needs it, settle a finished check from the kernel's verified record, store the verdict under its binding
// and owe the check run (and each merge group's) as call effects. A judge outage, a refused receipt or a missing result is "not
// covered": it never passes.
import { createHash } from "node:crypto";
import { text, z, type HostApi } from "@aidenhq/core-sdk";
import { checkRun, compare, type CallEffect, type PrFacts, type ReviewFacts } from "./checker.ts";
import * as gh from "./checker.ts";
import { bindingKey, fromBox, fromPre, groupVerdict, opinions, pre, verdict, type Baseline, type BoxResult, type Cover, type Verdict } from "./decide.ts";
import { NoRoom, markWorkPass, readWithin } from "./room.ts";
import { allRepos, readSetting, repoSetting, type RepoSetting } from "./settings.ts";

const CHECK = "approval-carry-judge";
// A run claimed but never given its check (the worker stopped between the two) is failed after this long, and the next pass claims again.
const STRANDED = "15 minutes";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const Judged = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("clean") }),
  z.object({ kind: z.literal("protected"), paths: z.array(z.string()) }),
  z.object({ kind: z.literal("rated"), rating: z.enum(["trivial", "same_intent", "different"]), reason: z.string(), change: z.string().optional(), model: z.string() }),
  z.object({ kind: z.literal("error"), why: z.string() }),
]);
const parseJudged = (v: unknown): BoxResult => {
  const r = Judged.safeParse(v);
  return r.success ? r.data : { kind: "error", why: "the judge's result is not one this module knows" };
};

type Stored = { baselines: (Baseline & { approvedBase: string })[] };

/** Each new approval's baseline, fixed when it is first seen: the base branch at the review's own time and the base commit it was reviewed against (M). */
async function recordBaselines(ctx: HostApi, repo: string, number: number, reviews: ReviewFacts): Promise<Stored> {
  const rows = (await ctx.db.query("select review_id, reviewer, commit, base_ref, approved_base from baseline where repo = $1 and number = $2", [repo, number])).rows;
  const known = new Map(rows.map((r) => [Number(r.review_id), r]));
  for (const r of reviews) {
    if (r.state !== "APPROVED" || !r.writer) continue;
    const had = known.get(r.id);
    // A base commit that could not be found yet (an empty M) is looked up again; nothing else is ever rewritten.
    if (had && text(had.approved_base)) continue;
    const baseRef = had ? text(had.base_ref) : await gh.baseAt(ctx, repo, number, r.at);
    const m = (await compare(ctx, repo, baseRef, r.commit)).merge_base;
    await ctx.db.query(
      `insert into baseline (repo, number, review_id, reviewer, commit, base_ref, approved_base) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (review_id) do update set approved_base = excluded.approved_base where baseline.approved_base = ''`,
      [repo, number, r.id, r.reviewer, r.commit, baseRef, m],
    );
    known.set(r.id, { review_id: r.id, reviewer: r.reviewer, commit: r.commit, base_ref: baseRef, approved_base: m });
  }
  return { baselines: [...known.values()].map((r) => ({ reviewId: Number(r.review_id), reviewer: text(r.reviewer), commit: text(r.commit), baseRef: text(r.base_ref), approvedBase: text(r.approved_base) })) };
}

type Bind = { repo: string; number: number; head: string; approved: string; baseMerged: string; approvedBase: string; model: string };

/** The judge's answer for one approval at one binding: a done run's stored result, a run still going, or a run started now (the next attempt after a failed one when `rerun`). */
async function rate(ctx: HostApi, pr: PrFacts, b: Bind, rerun: boolean): Promise<BoxResult> {
  const key = [b.repo, b.number, b.head, b.approved, b.baseMerged, b.model];
  const last = (await ctx.db.query("select id, state, result, attempt from ratings where repo = $1 and number = $2 and head = $3 and approved = $4 and base_merged = $5 and model = $6 order by attempt desc limit 1", key)).rows[0];
  if (last?.state === "done") return parseJudged(last.result);
  if (last?.state === "running") return { kind: "running" };
  if (last && !rerun) return parseJudged(last.result);
  if (!b.approvedBase) return { kind: "error", why: "the base commit the approval was reviewed against is not known" };
  const attempt = last ? Number(last.attempt) + 1 : 1;
  const claimed = (
    await ctx.db.query(
      `insert into ratings (repo, number, head, approved, base_merged, model, attempt, state, approved_base) values ($1, $2, $3, $4, $5, $6, $7, 'running', $8)
       on conflict do nothing returning id`,
      [...key, attempt, b.approvedBase],
    )
  ).rows[0];
  // Another pass claimed it first: it is running.
  if (!claimed) return { kind: "running" };
  const id = Number(claimed.id);
  try {
    // The PR's words and threads ride in one uploaded file, whole: the judge reads them through its tools.
    const context = contextFile({ number: b.number, title: pr.title, body: pr.body, commits: await gh.commits(ctx, b.repo, b.number), threads: await gh.threads(ctx, b.repo, b.number) });
    const uploaded = z.object({ sha256: z.string() }).parse(await readWithin(ctx, "uploading the judge's inputs", () => ctx.host("checks.input", { content: context })));
    // Keyed by the binding and attempt: a claim rolled back after the launch (a due pass that did not commit) finds the same check.
    const started = z.object({ id: z.string(), hash: z.string() }).parse(await readWithin(ctx, "starting the judge", () => ctx.host("checks.run", { check: CHECK, repo: b.repo, sha: b.head, spec: { approved: b.approved, base_merged: b.baseMerged, approved_base: b.approvedBase, model: b.model, context: uploaded.sha256 }, key: `approval-carry:${sha256(`${key.join("|")}|${attempt}`).slice(0, 48)}` })));
    await ctx.db.query("update ratings set check_id = $2, check_hash = $3, context = $4 where id = $1", [id, started.id, started.hash, uploaded.sha256]);
    // The check may have ended before it was linked (its `check.finished` found no row): settled here.
    const view = z.object({ state: z.string() }).safeParse(await ctx.host("checks.result", { id: started.id }));
    if (view.success && view.data.state === "exited") return finished(ctx, id, started.id, started.hash, b);
    return { kind: "running" };
  } catch (e) {
    // The pass ran out of room: its transaction rolls back, so the item stays owed for the continuation.
    if (e instanceof NoRoom) throw e;
    const why = `the judge could not start: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
    await ctx.db.query("update ratings set state = 'failed', result = $2 where id = $1", [id, JSON.stringify({ kind: "error", why })]);
    // The checker App went away under the read: the caller records that set-up state, not a failed judge attempt.
    if (e instanceof gh.AppRequired) throw e;
    return { kind: "error", why };
  }
}

// The kernel keeps an uploaded input to 2 MiB (as JSON text, which escapes), so the PR's words are cut to fit, loudest first: the
// description and each thread comment to a share of the room, never the commit list or the first lines of anything.
const CONTEXT_MAX = 1_900_000;
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
type Context = { number: number; title: string; body: string; commits: { sha: string; message: string }[]; threads: unknown[] };
export function contextFile(c: Context): string {
  let out = JSON.stringify(c);
  for (let keep = 200_000; bytes(out) > CONTEXT_MAX && keep >= 500; keep = Math.floor(keep / 2)) {
    const cut = (t: string) => (t.length > keep ? `${t.slice(0, keep)}\n[cut: ${t.length - keep} more characters]` : t);
    out = JSON.stringify({ ...c, body: cut(c.body), commits: c.commits.map((x) => ({ ...x, message: cut(x.message) })), threads: c.threads.map((t) => (typeof t === "object" && t !== null && "body" in t && typeof t.body === "string" ? { ...t, body: cut(t.body) } : t)) });
  }
  return out;
}

const Bound = z.object({ bound: z.object({ head: z.string(), approved: z.string(), base_merged: z.string(), approved_base: z.string(), model: z.string(), context: z.string() }) });

/** A run's result from the kernel's record of its check, after the receipt verifies against this module's recipe, that head and those exact bytes. */
async function finished(ctx: HostApi, id: number, check: string, hash: string, b: { repo: string; head: string }): Promise<BoxResult> {
  const fail = async (why: string): Promise<BoxResult> => {
    await ctx.db.query("update ratings set state = 'failed', result = $2 where id = $1 and state = 'running'", [id, JSON.stringify({ kind: "error", why: why.slice(0, 500) })]);
    return { kind: "error", why };
  };
  const view = z.object({ receipt: z.record(z.string(), z.unknown()).nullable().optional(), result: z.object({ result: z.string().optional() }).nullable().optional() }).parse(await ctx.host("checks.result", { id: check }));
  const receipt = view.receipt;
  const result = view.result?.result;
  if (!receipt) return fail("the judge ended with no receipt");
  if (receipt.verdict !== "pass" || result === undefined) return fail(`the judge failed: ${text(receipt.summary).slice(0, 300)}`);
  const ok = z.object({ ok: z.boolean(), why: z.string().optional() }).parse(await ctx.host("checks.verify", { receipt, binding: { repo: b.repo, head: b.head, run: CHECK, hash, result: sha256(result) }, id: check }));
  if (!ok.ok) return fail(`the judge's receipt is refused: ${ok.why ?? "no reason"}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    // ignore: a result that is not JSON is the failure recorded below
    return fail("the judge's result is not JSON");
  }
  // The receipt binds the result's bytes and not the spec: the result repeats the inputs the run was started with.
  const row = (await ctx.db.query("select head, approved, base_merged, approved_base, model, context from ratings where id = $1", [id])).rows[0];
  const bound = Bound.safeParse(parsed);
  if (!row || !bound.success || Object.entries(bound.data.bound).some(([k, v]) => v !== text(row[k]))) return fail("the judge's result is bound to other inputs than the run was started with");
  const r = parseJudged(parsed);
  // A modelled error is a failed run (rerun later); anything else is the rating.
  await ctx.db.query("update ratings set state = $2, result = $3, receipt = $4 where id = $1 and state = 'running'", [id, r.kind === "error" ? "failed" : "done", JSON.stringify(r), JSON.stringify(receipt)]);
  return r;
}

/** `check.finished`, DB only: the rating this module's run for that check is settled from the kernel's record, then its PR is due now (judged from live facts by the due pass, showing the result without starting another run). */
export async function settle(ctx: HostApi, check: string, position: string): Promise<Emit[]> {
  const row = (await ctx.db.query("select id, repo, number, head, check_hash from ratings where check_id = $1 and state = 'running'", [check])).rows[0];
  if (!row) return [];
  await finished(ctx, Number(row.id), check, text(row.check_hash), { repo: text(row.repo), head: text(row.head) });
  return owe(ctx, text(row.repo), Number(row.number), position, { rerun: false });
}

/** The binding a verdict is stored and verified under: everything its answer depends on. */
export async function bindingOf(ctx: HostApi, pr: PrFacts, repo: string, number: number, reviews: ReviewFacts, settingsRev: number): Promise<{ binding: string; baseMerged: string }> {
  const baseMerged = (await compare(ctx, repo, pr.base_ref, pr.head)).merge_base;
  return { baseMerged, binding: sha256(bindingKey({ repo, number, head: pr.head, baseRef: pr.base_ref, baseMerged, settingsRev, reviews: reviews.map((r) => ({ id: r.id, state: r.writer ? r.state : `${r.state}:no-write-access` })) })) };
}

const short = (s: string) => s.slice(0, 12);
function decisionRecord(pr: PrFacts, baseMerged: string, set: RepoSetting, covers: Cover[], boxes: Map<number, BoxResult>): string {
  const lines = covers.map((c) => {
    const box = boxes.get(c.reviewId);
    const rating = box?.kind === "rated" ? ` (${box.rating}: ${box.reason}; model ${box.model})` : c.detail ? ` (${c.detail})` : "";
    return `- ${c.reviewer}'s approval at ${short(c.commit)}: ${c.why}${rating}`;
  });
  return `\n\nDecision record\nhead ${short(pr.head)}, base commit ${short(baseMerged)}, mode ${set.mode}, model ${set.model}, cost not recorded\n${lines.join("\n") || "- no approval"}`;
}

/**
 * Judges one PR now from live facts and owes the checks that follows: its own check run when its stored verdict changed, and each
 * active merge group's it belongs to. `rerun` claims the next attempt for a judge run that failed at this same binding.
 */
export async function evaluate(ctx: HostApi, repo: string, number: number, position: string, rerun = true): Promise<CallEffect[]> {
  const setting = await readSetting(ctx);
  const set = repoSetting(setting.value, repo);
  if (!set?.enabled) return [];
  const pr = await gh.pr(ctx, repo, number);
  if (pr.state !== "OPEN") return [];
  const reviews = await gh.reviews(ctx, repo, number);
  const { baselines } = await recordBaselines(ctx, repo, number, reviews);
  const { approvals, blocking } = opinions(reviews, set.mode, baselines);
  const { binding, baseMerged } = await bindingOf(ctx, pr, repo, number, reviews, setting.rev);
  const covers: Cover[] = [];
  const boxes = new Map<number, BoxResult>();
  for (const a of approvals) {
    // History is read only when the cheap checks need it: another base or the same head decide without it.
    const needsHistory = a.baseRef === pr.base_ref && a.commit !== pr.head;
    const ancestor = needsHistory ? ["ahead", "identical"].includes((await compare(ctx, repo, a.commit, pr.head)).status) : true;
    const p = pre(a, { head: pr.head, baseRef: pr.base_ref }, ancestor);
    if (p !== "needs_box") {
      covers.push(fromPre(a, p));
      continue;
    }
    const approvedBase = baselines.find((x) => x.reviewId === a.reviewId)?.approvedBase ?? "";
    const box = await rate(ctx, pr, { repo, number, head: pr.head, approved: a.commit, baseMerged, approvedBase, model: set.model }, rerun);
    boxes.set(a.reviewId, box);
    covers.push(fromBox(a, box));
  }
  const v = verdict(set.mode, covers, blocking);
  const summary = v.summary + decisionRecord(pr, baseMerged, set, covers, boxes);
  const effects = await store(ctx, repo, number, pr.head, binding, set, { ...v, summary }, covers, position);
  return effects;
}

/** Stores the verdict under its binding. A changed verdict owes its check run; a change from the PR's last verdict also re-checks the merge groups it is in. */
async function store(ctx: HostApi, repo: string, number: number, head: string, binding: string, set: RepoSetting, v: Verdict, covers: Cover[], position: string): Promise<CallEffect[]> {
  // What GitHub shows on this head is the last verdict posted for it, whatever binding it had: a PR that returns to an earlier binding posts again.
  const latest = (await ctx.db.query("select head, conclusion, reason, title, summary from verdicts where repo = $1 and number = $2 order by at desc limit 1", [repo, number])).rows[0];
  const shown = latest?.head === head ? latest : undefined;
  const effects: CallEffect[] = [];
  const posted = shown && shown.conclusion === v.conclusion && shown.title === v.title && shown.summary === v.summary;
  if (!posted) effects.push(checkRun(position, set.mode, repo, head, v));
  if (!posted || !latest || latest.conclusion !== v.conclusion || latest.reason !== v.reason) effects.push(...(await groupChecks(ctx, repo, number, position, { binding, reason: v.reason })));
  // Stored last: a failure above leaves no row, so a retry still owes the check run (a stored verdict reads as already posted).
  await ctx.db.query(
    `insert into verdicts (repo, number, head, binding, mode, conclusion, reason, title, uncovered, covers, summary) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (repo, number, binding) do update set mode = excluded.mode, conclusion = excluded.conclusion, reason = excluded.reason, title = excluded.title, uncovered = excluded.uncovered, covers = excluded.covers, summary = excluded.summary, at = now(), superseded_at = null`,
    [repo, number, head, binding, set.mode, v.conclusion, v.reason, v.title, `{${v.uncovered.join(",")}}`, JSON.stringify(covers), v.summary],
  );
  // The PR's other verdicts are replaced by this one: retention drops them after a while.
  await ctx.db.query("update verdicts set superseded_at = now() where repo = $1 and number = $2 and binding <> $3 and superseded_at is null", [repo, number, binding]);
  return effects;
}

type Own = { number: number; binding: string; reason: string };
/** The check run on one merge group's commit: each member PR must hold a current pass at its queued head. */
async function groupCheck(ctx: HostApi, g: { group_sha: string; repo: string; prs: unknown }, position: string, own?: Own): Promise<CallEffect[]> {
  const setting = await readSetting(ctx);
  const set = repoSetting(setting.value, g.repo);
  if (!set?.enabled) return [];
  const members = z.array(z.object({ number: z.number(), head: z.string() })).parse(g.prs);
  const states = [];
  for (const m of members) {
    // A member counts only while it still stands as the verdict says: live head, reviews, target and settings.
    const pr = await gh.pr(ctx, g.repo, m.number);
    const live = pr.state === "OPEN" && pr.head === m.head;
    const { binding } = live ? await bindingOf(ctx, pr, g.repo, m.number, await gh.reviews(ctx, g.repo, m.number), setting.rev) : { binding: "" };
    // The verdict being stored now is not yet a row: it stands in for its own binding.
    const row = !live ? undefined : own && own.number === m.number && own.binding === binding ? { reason: own.reason } : (await ctx.db.query("select reason from verdicts where repo = $1 and number = $2 and binding = $3", [g.repo, m.number, binding])).rows[0];
    states.push({ number: m.number, head: m.head, pass: row?.reason === "ok", pending: row?.reason === "pending" });
  }
  return [checkRun(position, set.mode, g.repo, g.group_sha, groupVerdict(set.mode, states))];
}

/** Every active merge group that holds this PR, checked again. */
async function groupChecks(ctx: HostApi, repo: string, number: number, position: string, verdictNow: { binding: string; reason: string }): Promise<CallEffect[]> {
  const groups = (await ctx.db.query("select group_sha, repo, prs from groups where active and repo = $1 and prs @> $2::jsonb", [repo, JSON.stringify([{ number }])])).rows;
  const out: CallEffect[] = [];
  for (const g of groups) out.push(...(await groupCheck(ctx, { group_sha: text(g.group_sha), repo: text(g.repo), prs: g.prs }, position, { number, ...verdictNow })));
  return out;
}

/**
 * The queue's commit as the feed reported it, DB only: recorded active, due now with its members (each judged from live facts first
 * by the due pass, which works PRs before groups), and `record` (the checker App is missing) only notes it, as `markRepoDue` asks again once the App works.
 */
export async function groupRequested(ctx: HostApi, repo: string, d: { head: string; base_ref: string; prs: { number: number; head: string }[] }, position: string, record = false): Promise<Emit[]> {
  const set = repoSetting((await readSetting(ctx)).value, repo);
  if (!set?.enabled) return [];
  await ctx.db.query(
    `insert into groups (group_sha, repo, base_ref, prs, recheck_at) values ($1, $2, $3, $4, case when $5::boolean then null else now() end)
     on conflict (group_sha) do update set prs = excluded.prs, base_ref = excluded.base_ref, active = true, recheck_at = excluded.recheck_at`,
    [d.head, repo, d.base_ref, JSON.stringify(d.prs), record],
  );
  if (record) return [];
  for (const m of d.prs) await markPrDue(ctx.db.query, repo, m.number, { head: m.head, rerun: false });
  return [{ position, kind: "emit", event: DUE, body: {} }];
}

export async function groupClosed(ctx: HostApi, head: string): Promise<void> {
  await ctx.db.query("update groups set active = false where group_sha = $1", [head]);
}

/** A later review by an approver, recorded beside the ratings of that approver's approvals (observe mode's tuning record): the first thing they did about the head they were rating. */
export async function outcome(ctx: HostApi, repo: string, number: number, reviewer: string, state: string, head: string): Promise<void> {
  const next = state === "APPROVED" ? "re-approved" : state === "CHANGES_REQUESTED" ? "changes_requested" : "";
  if (!next) return;
  await ctx.db.query(
    `insert into outcomes (rating_id, next_state, by) select r.id, $4, lower($3) from ratings r where r.repo = $1 and r.number = $2 and r.head = $5 and r.state in ('running', 'done')
       and exists (select 1 from baseline b where b.repo = r.repo and b.number = r.number and b.commit = r.approved and lower(b.reviewer) = lower($3))
     on conflict do nothing`,
    [repo, number, reviewer, next, head],
  );
}

export const DUE = "approval_carry.due";
export type Emit = { position: string; kind: "emit"; event: typeof DUE; body: Record<string, never> };
const Snapshot = z.object({ at: z.string(), prs: z.array(z.object({ number: z.number(), head: z.string(), base_ref: z.string(), reviews: z.string() })) });
const BACKOFF_MS = 5 * 60_000;
const BACKOFF_MAX_MS = 6 * 3_600_000;
const due = (position: string): Emit => ({ position, kind: "emit", event: DUE, body: {} });

/**
 * One PR is due now, DB only (a handler's event: the due pass reads GitHub and starts the judge). `head` and `baseRef` come from
 * the event when it carries them, else what the row or the last judging kept; a new head starts the backoff over. `rerun: false`
 * shows a result already settled without starting another run first.
 */
async function markPrDue(q: HostApi["db"]["query"], repo: string, number: number, o: { head?: string; baseRef?: string; rerun: boolean }): Promise<void> {
  const head = o.head || null, baseRef = o.baseRef || null;
  await q(
    `insert into due (repo, number, head, base_ref, reviews, next_at, rerun)
     select $1::text, $2::int, coalesce($3::text, s.head, ''), coalesce($4::text, s.base_ref, ''), coalesce(s.reviews, ''), now(), $5::boolean
     from (select 1) one left join seen s on s.repo = $1::text and s.number = $2::int
     on conflict (repo, number) do update set tries = case when $3::text is null or due.head = $3::text then due.tries else 0 end,
       head = coalesce($3::text, due.head), base_ref = coalesce($4::text, due.base_ref), next_at = now(), rerun = $5::boolean`,
    [repo, number, head, baseRef, o.rerun],
  );
}

/** A PR's event owes its judging: it is marked due and one `approval_carry.due` is owed (nothing for a repo that is not enabled). */
export async function owe(ctx: HostApi, repo: string, number: number, position: string, o: { head?: string; baseRef?: string; rerun: boolean }): Promise<Emit[]> {
  if (!repoSetting((await readSetting(ctx)).value, repo)?.enabled) return [];
  await markPrDue(ctx.db.query, repo, number, o);
  return [due(position)];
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
  await ctx.db.query(`update ratings set state = 'failed', result = '{"kind":"error","why":"the judge run was never started"}' where repo = $1 and state = 'running' and check_id is null and at < now() - interval '${STRANDED}'`, [repo]);
  const settled = new Set<number>();
  for (const r of (await ctx.db.query("select id, number, head, check_id, check_hash from ratings where repo = $1 and state = 'running' and check_id is not null", [repo])).rows) {
    // A check still launching or running has no receipt yet: its own `check.finished` settles it.
    const view = z.object({ state: z.string() }).safeParse(await ctx.host("checks.result", { id: text(r.check_id) }));
    if (!view.success || view.data.state !== "exited") continue;
    await finished(ctx, Number(r.id), text(r.check_id), text(r.check_hash), { repo, head: text(r.head) });
    settled.add(Number(r.number));
  }
  const open = s.data.prs.map((p) => p.number);
  await ctx.db.query("delete from due where repo = $1 and not (number = any($2))", [repo, open]);
  const seen = new Map((await ctx.db.query("select number, head, base_ref, reviews from seen where repo = $1", [repo])).rows.map((r) => [Number(r.number), r]));
  const latest = new Map((await ctx.db.query("select distinct on (number) number, head, reason from verdicts where repo = $1 order by number, at desc", [repo])).rows.map((r) => [Number(r.number), r]));
  for (const p of s.data.prs) {
    const was = seen.get(p.number);
    const v = latest.get(p.number);
    const drift = !was || was.head !== p.head || was.base_ref !== p.base_ref || was.reviews !== p.reviews;
    const waiting = !v || v.head !== p.head || v.reason === "pending" || v.reason === "outage";
    if (!drift && !waiting && !settled.has(p.number)) continue;
    await ctx.db.query(
      `insert into due (repo, number, head, base_ref, reviews, next_at) values ($1, $2, $3, $4, $5, $6)
       on conflict (repo, number) do update set base_ref = excluded.base_ref, reviews = excluded.reviews,
         tries = case when due.head = excluded.head then due.tries else 0 end,
         next_at = case when due.head = excluded.head then due.next_at else excluded.next_at end, head = excluded.head`,
      [repo, p.number, p.head, p.base_ref, p.reviews, s.data.at],
    );
  }
  // A result settled here is shown at once (its PR due now, whatever backoff it had), and without starting another run first.
  if (settled.size) await ctx.db.query("update due set next_at = least(next_at, $3), rerun = false where repo = $1 and number = any($2)", [repo, [...settled], s.data.at]);
  const owed = (await ctx.db.query("select 1 from due where repo = $1 and next_at <= $2 limit 1", [repo, s.data.at])).rows.length > 0 || (await otherDue(ctx.db.query));
  return owed ? [due(position)] : [];
}

type DueRow = { repo: string; number: number; head: string; base_ref: string; reviews: string; tries: number; rerun: boolean };
const Due = z.object({ repo: z.string(), number: z.coerce.number(), head: z.string(), base_ref: z.string(), reviews: z.string(), tries: z.coerce.number(), rerun: z.boolean() });

/** The oldest due PR (deterministic order, so a pass whose judging failed finds the same row again to back it off). */
async function oldestDue(q: HostApi["db"]["query"]): Promise<DueRow | undefined> {
  const row = (await q("select repo, number, head, base_ref, reviews, tries, rerun from due where next_at <= now() order by next_at, repo, number limit 1")).rows[0];
  return row ? Due.parse(row) : undefined;
}

/** One due PR waits longer: 5 minutes doubling to 6 hours (no attempt cap). */
async function backOff(q: HostApi["db"]["query"], r: DueRow): Promise<void> {
  await q("update due set rerun = true, tries = tries + 1, next_at = now() + make_interval(secs => $4) where repo = $1 and number = $2 and head = $3", [r.repo, r.number, r.head, Math.min(BACKOFF_MS * 2 ** r.tries, BACKOFF_MAX_MS) / 1000]);
}

/** Repo listings, group rechecks and kept dismissals that are due (the last two on repos where the checker App works). */
const OTHER_DUE = `select 1 from listings where next_at <= now()
  union all select 1 from groups g where g.active and g.recheck_at <= now() and not exists (select 1 from needs_app n where n.repo = g.repo)
  union all select 1 from pending_dismissals p where p.retry_at <= now() and not exists (select 1 from needs_app n where n.repo = p.repo)`;
const otherDue = async (q: HostApi["db"]["query"]): Promise<boolean> => (await q(`${OTHER_DUE} limit 1`)).rows.length > 0;

/** Whether more work is due now (a PR, a merge group or a kept dismissal): one more `approval_carry.due`. */
export async function moreDue(q: HostApi["db"]["query"], position: string): Promise<Emit[]> {
  return (await q("select 1 from due where next_at <= now() limit 1")).rows.length || (await otherDue(q)) ? [due(position)] : [];
}

type GroupRow = { group_sha: string; repo: string; prs: unknown };
const oldestGroup = async (q: HostApi["db"]["query"]): Promise<GroupRow | undefined> => {
  const g = (await q("select group_sha, repo, prs from groups g where g.active and g.recheck_at <= now() and not exists (select 1 from needs_app n where n.repo = g.repo) order by recheck_at, group_sha limit 1")).rows[0];
  return g ? { group_sha: text(g.group_sha), repo: text(g.repo), prs: g.prs } : undefined;
};
const oldestDismissal = async (q: HostApi["db"]["query"]) =>
  (await q("select repo, number, head, review_ids from pending_dismissals p where p.retry_at <= now() and not exists (select 1 from needs_app n where n.repo = p.repo) order by retry_at, repo, number, head limit 1")).rows[0];

export type Work = { kind: "pr"; pr: DueRow } | { kind: "listing"; repo: string; tries: number } | { kind: "group"; group: GroupRow } | { kind: "dismissal"; repo: string; number: number; head: string; review_ids: unknown };
/** What the next due pass works on: the oldest due PR, else the oldest repo listing, else the oldest merge group to check again, else the oldest kept dismissal. */
export async function nextWork(q: HostApi["db"]["query"]): Promise<Work | undefined> {
  const pr = await oldestDue(q);
  if (pr) return { kind: "pr", pr };
  const listing = (await q("select repo, tries from listings where next_at <= now() order by next_at, repo limit 1")).rows[0];
  if (listing) return { kind: "listing", repo: text(listing.repo), tries: Number(listing.tries) };
  const group = await oldestGroup(q);
  if (group) return { kind: "group", group };
  const d = (await q("select repo, number, head, review_ids from pending_dismissals p where p.retry_at <= now() and not exists (select 1 from needs_app n where n.repo = p.repo) order by retry_at, repo, number, head limit 1")).rows[0];
  return d ? { kind: "dismissal", repo: text(d.repo), number: Number(d.number), head: text(d.head), review_ids: d.review_ids } : undefined;
}

/** The work item a pass failed on waits (a PR or a listing: 5 minutes doubling; a group or dismissal: 5 minutes). */
export async function backOffWork(q: HostApi["db"]["query"], w: Work): Promise<void> {
  if (w.kind === "pr") await backOff(q, w.pr);
  else if (w.kind === "listing") await q("update listings set tries = tries + 1, next_at = now() + make_interval(secs => $2) where repo = $1", [w.repo, Math.min(BACKOFF_MS * 2 ** w.tries, BACKOFF_MAX_MS) / 1000]);
  else if (w.kind === "group") await q("update groups set recheck_at = now() + make_interval(secs => $2) where group_sha = $1", [w.group.group_sha, BACKOFF_MS / 1000]);
  else await q("update pending_dismissals set retry_at = now() + make_interval(secs => $4) where repo = $1 and number = $2 and head = $3", [w.repo, w.number, w.head, BACKOFF_MS / 1000]);
}

/**
 * A cut item waits a minute: the pass ran out of its call's room, not the item's fault, so no try is counted and nothing is
 * logged as a failure. It must not stay ready, or every continuation would take the same oldest item and starve the rest;
 * the minute tick works it again once its wait ends.
 */
export async function deferWork(q: HostApi["db"]["query"], w: Work): Promise<void> {
  if (w.kind === "pr") await q("update due set next_at = now() + interval '1 minute' where repo = $1 and number = $2 and head = $3", [w.pr.repo, w.pr.number, w.pr.head]);
  else if (w.kind === "listing") await q("update listings set next_at = now() + interval '1 minute' where repo = $1", [w.repo]);
  else if (w.kind === "group") await q("update groups set recheck_at = now() + interval '1 minute' where group_sha = $1", [w.group.group_sha]);
  else await q("update pending_dismissals set retry_at = now() + interval '1 minute' where repo = $1 and number = $2 and head = $3", [w.repo, w.number, w.head]);
}

/**
 * Records what a repo's open PRs owe, DB only: each is due now, keyed (repo, number) with its head (a head already due keeps its
 * tries), and due rows of PRs no longer open go. Its active merge groups and kept dismissals are due too. Nothing is judged here.
 */
async function markRepoDue(q: HostApi["db"]["query"], repo: string, prs: { number: number; head: string }[]): Promise<void> {
  await q("delete from due where repo = $1 and not (number = any($2))", [repo, prs.map((p) => p.number)]);
  if (prs.length)
    await q(
      `insert into due (repo, number, head, base_ref, reviews, next_at)
       select $1, t.n, t.h, coalesce(s.base_ref, ''), coalesce(s.reviews, ''), now() from unnest($2::int[], $3::text[]) as t(n, h) left join seen s on s.repo = $1 and s.number = t.n
       on conflict (repo, number) do update set tries = case when due.head = excluded.head then due.tries else 0 end, head = excluded.head, next_at = least(due.next_at, excluded.next_at)`,
      [repo, prs.map((p) => p.number), prs.map((p) => p.head)],
    );
  await q("update groups set recheck_at = now() where active and repo = $1 and recheck_at is null", [repo]);
  await q("update pending_dismissals set retry_at = least(retry_at, now()) where repo = $1", [repo]);
}

const DISMISS_MESSAGE = "AidenHQ's approval check can't carry this approval to the current head; a fresh review is needed";

/** The dismissal made from live facts: only approvals the current failing verdict at that head still lists. */
async function dismissNow(ctx: HostApi, repo: string, number: number, head: string, requested: number[], position: string): Promise<CallEffect[]> {
  const setting = await readSetting(ctx);
  const set = repoSetting(setting.value, repo);
  if (set?.enabled !== true || set.mode !== "enforce") return [];
  // The failure must still be the PR's current verdict: bound to its live head, reviews, target and settings.
  const pr = await gh.pr(ctx, repo, number);
  if (pr.state !== "OPEN" || pr.head !== head) return [];
  const { binding } = await bindingOf(ctx, pr, repo, number, await gh.reviews(ctx, repo, number), setting.rev);
  const v = (await ctx.db.query("select conclusion, uncovered from verdicts where repo = $1 and number = $2 and binding = $3 and mode = 'enforce'", [repo, number, binding])).rows[0];
  if (v?.conclusion !== "failure") return [];
  const uncovered = new Set(z.array(z.coerce.number()).parse(v.uncovered));
  const ids = requested.filter((id) => uncovered.has(id));
  if (!ids.length) return [];
  const reviewers = [...new Set((await ctx.db.query("select reviewer from baseline where review_id = any($1)", [ids])).rows.map((r) => text(r.reviewer)))];
  return [...ids.map((id) => gh.call(position, "checker_dismiss_review", { repo, number, review_id: id, head, message: DISMISS_MESSAGE })), gh.call(position, "checker_request_reviewers", { repo, number, reviewers })];
}

/**
 * `approval_carry.due`: the oldest due PR judged by its full binding, in the caller's transaction with the effects it owes, so a
 * stored verdict never outlives a lost check post. A verdict still pending or in an outage waits longer; any other is done, its
 * facts kept in `seen`. With no PR due, one merge group is checked again, then one kept dismissal applied (its PR judged first).
 * A judging that throws (GitHub, or a database error that aborts the transaction) is the caller's to back off after the rollback.
 */
export async function drain(ctx: HostApi, position: string, work?: Work): Promise<(CallEffect | Emit)[]> {
  markWorkPass(ctx);
  const q = ctx.db.query;
  const w = work ?? (await nextWork(q));
  if (!w) return [];
  if (w.kind === "listing") {
    // A repo switched off since is nothing to list. A read that fails throws: the caller backs the listing off.
    if (repoSetting((await readSetting(ctx)).value, w.repo)?.enabled) {
      await markRepoDue(q, w.repo, await gh.openPrs(ctx, w.repo));
      await haveApp(q, w.repo);
    }
    await q("delete from listings where repo = $1", [w.repo]);
    return moreDue(q, position);
  }
  if (w.kind === "group") {
    const out = await groupCheck(ctx, w.group, position);
    await q("update groups set recheck_at = null where group_sha = $1", [w.group.group_sha]);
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
    out.push(...(await dismissNow(ctx, w.repo, w.number, w.head, z.array(z.coerce.number()).parse(w.review_ids), position)));
    await q("delete from pending_dismissals where repo = $1 and number = $2 and head = $3", [w.repo, w.number, w.head]);
    return [...out, ...(await moreDue(q, position))];
  }
  const r = w.pr;
  // A repo switched off after its PRs were queued has nothing to judge: its rows go.
  if (!repoSetting((await readSetting(ctx)).value, r.repo)?.enabled) {
    await q("delete from due where repo = $1", [r.repo]);
    return moreDue(q, position);
  }
  const out: (CallEffect | Emit)[] = await evaluate(ctx, r.repo, r.number, position, r.rerun);
  const v = (await q("select reason from verdicts where repo = $1 and number = $2 order by at desc limit 1", [r.repo, r.number])).rows[0];
  if (v !== undefined && v.reason !== "pending" && v.reason !== "outage") {
    await q("insert into seen (repo, number, head, base_ref, reviews) values ($1, $2, $3, $4, $5) on conflict (repo, number) do update set head = excluded.head, base_ref = excluded.base_ref, reviews = excluded.reviews", [r.repo, r.number, r.head, r.base_ref, r.reviews]);
    await q("delete from due where repo = $1 and number = $2 and head = $3", [r.repo, r.number, r.head]);
  } else await backOff(q, r);
  return [...out, ...(await moreDue(q, position))];
}

/**
 * Repos whose setting is newly enabled, or whose mode or model changed since last seen: their open PRs are judged once, so switching
 * on never leaves a PR waiting at "Expected". Each is recorded as a listing for the due pass (`recordListings`), then `seen` records
 * the settings as processed (a listing that fails is backed off on its own).
 */
export async function changedRepos(ctx: HostApi): Promise<{ repos: string[]; seen(): Promise<void> }> {
  const all = allRepos((await readSetting(ctx)).value);
  const prior = new Map((await ctx.db.query("select repo, enabled, mode, model from repo_state")).rows.map((r) => [text(r.repo), r]));
  // A repo waiting for the checker App is looked at again once its `retry_at` passes (the slow re-check; no install event reaches the module).
  const retry = new Set((await ctx.db.query("select repo from needs_app where retry_at <= now()")).rows.map((r) => text(r.repo)));
  const repos = Object.entries(all).filter(([repo, s]) => {
    const p = prior.get(repo);
    return s.enabled && (retry.has(repo) || !p || p.enabled !== true || p.mode !== s.mode || p.model !== s.model);
  }).map(([repo]) => repo);
  return {
    repos,
    async seen() {
      for (const [repo, s] of Object.entries(all)) {
        await ctx.db.query("insert into repo_state (repo, enabled, mode, model) values ($1, $2, $3, $4) on conflict (repo) do update set enabled = excluded.enabled, mode = excluded.mode, model = excluded.model", [repo, s.enabled, s.mode, s.model]);
      }
      await ctx.db.query("delete from repo_state where not (repo = any($1))", [Object.keys(all)]);
      await ctx.db.query("delete from needs_app where not (repo = any($1))", [Object.entries(all).filter(([, s]) => s.enabled).map(([repo]) => repo)]);
    },
  };
}

/** Whether the checker App is known to be missing on this repo (its settings pass found it so and has not yet seen it work). */
export async function waitingForApp(q: HostApi["db"]["query"], repo: string): Promise<boolean> {
  return (await q("select 1 from needs_app where repo = $1", [repo])).rows.length > 0;
}

/** Records the checker App missing on `repo`: its due work is dropped, events for it are skipped, and it is looked at again in an hour. */
export async function needApp(q: HostApi["db"]["query"], repo: string): Promise<void> {
  await q("insert into needs_app (repo, retry_at) values ($1, now() + interval '1 hour') on conflict (repo) do update set retry_at = excluded.retry_at", [repo]);
  await q("delete from due where repo = $1", [repo]);
  await q("delete from listings where repo = $1", [repo]);
  await q("update groups set recheck_at = null where repo = $1", [repo]);
}

/** Each repo's open PRs are owed a listing by the due pass (one already owed keeps its place). */
export async function recordListings(q: HostApi["db"]["query"], repos: string[]): Promise<void> {
  if (repos.length) await q("insert into listings (repo) select unnest($1::text[]) on conflict do nothing", [repos]);
}

/** The checker App works on `repo` again. */
async function haveApp(q: HostApi["db"]["query"], repo: string): Promise<void> {
  await q("delete from needs_app where repo = $1", [repo]);
}
