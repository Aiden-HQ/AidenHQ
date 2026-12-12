// Code review's rows, read as the rubric's facts and written as reviews finish. Every function takes one transaction.
import { createHash } from "node:crypto";
import { text, type HostApi, isMap } from "@aidenhq/core-sdk";
import { isComboEngine } from "../recipe/engine-types.ts";
import { label, reviewsItself, storedTier, type Combo, type Entry, type Moment } from "./config.ts";
import type { Facts, OpenFinding, Run } from "./rubric.ts";

export type Tx = { query: HostApi["db"]["query"] };
export type Ref = { repo: string; number: number };

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));
// Postgres hands a timestamptz back as a Date; `String(Date)` would drop its milliseconds and tie same-second attempts.
const time = (v: unknown): number => (v instanceof Date ? v.getTime() : new Date(String(v)).getTime());

/** One review run's id: the same head, moment and combo give the same id, so a replayed event queues nothing twice. Whether the
 *  combo gates is not part of it: a review of the head that was advice when it ran becomes the mandatory one when the tier
 *  names it again, instead of buying the same review twice. */
export const runId = (r: Ref & { head: string; moment: Moment; kind: string }, c: { engine: string; model: string; effort: string; mandatory?: boolean }) =>
  `cr-${createHash("sha256").update(JSON.stringify([r.repo, r.number, r.head, r.moment, r.kind, label(c)])).digest("hex").slice(0, 16)}`;

/** The run a row holds, or undefined for an engine this build does not know: that run is not current, so the head is owed its review again. */
function runOf(r: Record<string, unknown>): Run | undefined {
  const engine = r.engine;
  if (!isComboEngine(engine)) return undefined;
  const posted = r.posted === "pending" || r.posted === "posted" || r.posted === "refused" ? r.posted : null;
  const status = r.status === "queued" || r.status === "running" || r.status === "done" || r.status === "failed" || r.status === "skipped" ? r.status : "failed";
  return {
    id: text(r.id), kind: text(r.kind),
    engine,
    model: text(r.model), effort: text(r.effort), moment: r.moment === "push" ? "push" : "open", head: text(r.head), status, posted,
    why: typeof r.why === "string" ? r.why : null, partial: typeof r.partial === "string" ? r.partial : null, claimed: r.post_position !== null && r.post_position !== undefined,
    sent: r.post_claimed_at ? time(r.post_claimed_at) : null,
    tries: num(r.post_tries) || 0, mandatory: r.mandatory === true, created: time(r.created_at), ended: r.ended_at ? time(r.ended_at) : null,
  };
}

/** Marks a PR for the work pass at `at` (now by default): every writer of a run's state calls it, so a change is always reconciled. An earlier mark wins. */
export async function markDue(tx: Tx, p: Ref, at?: Date): Promise<void> {
  if (p.number <= 0) return;
  await tx.query("insert into due (repo, number, ready_at) values ($1, $2, coalesce($3, now())) on conflict (repo, number) do update set ready_at = least(due.ready_at, excluded.ready_at)", [p.repo, p.number, at ?? null]);
}

/** A skipped run is queued again at its head: the findings its earlier attempt filed never reached the PR, so they are dropped rather than handed to the new review as shown or posted in its place. */
export async function forgetUnposted(tx: Tx, run: string): Promise<void> {
  await tx.query("delete from run_findings where run = $1", [run]);
}

/** The PR's runs (advisory ones flagged) as the coverage decision reads them: a run at the head under another base branch (a retarget since) reviewed another change, so it counts as another head's. */
export async function prRuns(tx: Tx, p: Ref, head: string, baseRef: string): Promise<Run[]> {
  const rows = (await tx.query("select * from runs where repo = $1 and number = $2 and kind <> 'oneoff'", [p.repo, p.number])).rows;
  return rows.flatMap((r) => {
    const run = runOf(r);
    if (!run) return [];
    const other = run.head === head && typeof r.base_ref === "string" && r.base_ref !== "" && baseRef !== "" && r.base_ref !== baseRef;
    return [other ? { ...run, head: `${run.head}@${text(r.base_ref)}`, otherBase: true } : run];
  });
}

/** The facts the rubric judges a PR head by. `entry` is the repo's config (undefined: not watched). */
export async function factsFor(tx: Tx, entry: Entry | undefined, p: Ref, head: string, configErrors: string[] = []): Promise<Facts> {
  if (!entry) return { watched: false, configErrors, head, runs: [], open: [] };
  const pr = (await tx.query("select head, base_ref, draft, author, association, own, fork, tier, tier_head, tier_config from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  const t = storedTier(entry, pr, head);
  const runs = await prRuns(tx, p, head, text(pr?.base_ref));
  const waits = !pr || reviewsItself(entry, { draft: pr.draft === true, fork: pr.fork === true }) ? undefined : pr.draft === true && !entry.drafts ? "draft" : "fork";
  return { watched: true, seen: pr ? text(pr.head) : undefined, head, ...(t ? { tier: t } : {}), ...(waits ? { waits } : {}), runs, open: await openImportant(tx, p) };
}

/** Important findings still open that a mandatory run filed as important in a review it posted: any such posted evidence gates, so a later run rediscovering one can't hide it while its own post is pending or refused. */
async function openImportant(tx: Tx, p: Ref): Promise<OpenFinding[]> {
  return (await tx.query(
    `select f.id, f.title, f.path, f.line from findings f
     where f.repo = $1 and f.number = $2 and f.outcome is null
       and exists (select 1 from run_findings rf join runs r on r.id = rf.run where rf.id = f.id and r.repo = f.repo and r.number = f.number and rf.severity = 'important' and r.mandatory and r.posted = 'posted')
     order by f.id`,
    [p.repo, p.number],
  )).rows.map((r) => ({ id: text(r.id), title: text(r.title), path: text(r.path), line: num(r.line) }));
}

export type Finding = { id: string; severity: "important" | "nit" | "pre_existing"; path: string; line: number; title: string; why?: string; evidence?: string; anchor?: string; alt?: string; place?: "line" | "file" };

const SEVERITIES = ["important", "nit", "pre_existing"] as const;
const HEX = /^[0-9a-f]{16}$/;
const finding = (v: unknown): Finding | undefined => {
  if (!isMap(v)) return undefined;
  const severity = SEVERITIES.find((s) => s === v.severity);
  if (!severity || typeof v.id !== "string" || typeof v.path !== "string" || typeof v.title !== "string") return undefined;
  return { id: v.id, severity, path: v.path, line: typeof v.line === "number" ? v.line : 0, title: v.title.slice(0, 300), ...(typeof v.why === "string" ? { why: v.why.slice(0, 4000) } : {}), ...(typeof v.evidence === "string" ? { evidence: v.evidence.slice(0, 4000) } : {}),
    ...(typeof v.anchor === "string" && HEX.test(v.anchor) ? { anchor: v.anchor } : {}), ...(typeof v.alt === "string" && HEX.test(v.alt) ? { alt: v.alt } : {}),
    ...(v.place === "line" || v.place === "file" ? { place: v.place } : {}) };
};

/**
 * A finished review: the run is done and awaiting its post, its findings filed. A finding still open stays one row; one the
 * review itself saw fixed and reports again is a regression and opens again; one a person or agent answered stays closed and
 * the new report is filed under its other id (the review's report never re-files an answered finding it restated). A review
 * that did not finish (an engine failed, or important findings were withheld) fails, so it is tried again; only then does
 * nothing close.
 */
export async function recordReview(tx: Tx, run: string, review: unknown, o: { closes: boolean; check?: string } = { closes: true }): Promise<{ filed: number; fixed: number }> {
  const r = (await tx.query("select repo, number, status, check_id, mandatory from runs where id = $1 for update", [run])).rows[0];
  if (!r) throw new Error(`no review run ${run}`);
  // Only a run still waiting on this check records it: one already done, failed, superseded by a newer head, or queued again
  // with another check (its head came back) records nothing.
  if (r.status !== "running" || (o.check !== undefined && r.check_id !== o.check)) return { filed: 0, fixed: 0 };
  if (!isMap(review) || !Array.isArray(review.findings)) throw new Error("a review result has a findings list");
  const failed = Array.isArray(review.failed) ? review.failed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  const lost = isMap(review.withheld) ? num(review.withheld.important) || 0 : 0;
  if (failed.length || lost > 0) {
    const why = failed.length ? `the review did not finish: ${failed.join("; ")}` : `the review withheld ${lost} important finding${lost === 1 ? "" : "s"}: it did not finish`;
    await tx.query("update runs set status = 'failed', why = $2, review = $3, ended_at = now() where id = $1", [run, why.slice(0, 500), JSON.stringify(review)]);
    await markDue(tx, { repo: text(r.repo), number: num(r.number) });
    return { filed: 0, fixed: 0 };
  }
  const at = { repo: text(r.repo), number: num(r.number) };
  const mandatory = r.mandatory === true;
  let filed = 0;
  for (const given of review.findings.flatMap((x) => finding(x) ?? [])) {
    const held = (await tx.query("select outcome, outcome_by from findings where repo = $1 and number = $2 and id = $3", [at.repo, at.number, given.id])).rows[0];
    const answered = held?.outcome != null && held.outcome_by !== "review";
    const f = answered && given.alt && given.alt !== given.id ? { ...given, id: given.alt } : given;
    await tx.query("insert into run_findings (run, id, severity, path, line, title, why, evidence, anchor, place) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict do nothing", [run, f.id, f.severity, f.path, f.line, f.title, f.why ?? null, f.evidence ?? null, f.anchor ?? null, f.place ?? null]);
    const n = await tx.query(
      `insert into findings (repo, number, id, run, severity, path, line, title, why, evidence, anchor) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12)
       on conflict (repo, number, id) do update set run = case when $11 then excluded.run else findings.run end, severity = case when $11 then excluded.severity else findings.severity end, path = case when $11 then excluded.path else findings.path end,
         line = case when $11 then excluded.line else findings.line end, anchor = coalesce(excluded.anchor, findings.anchor),
         outcome = null, outcome_at = null, outcome_reason = null, outcome_by = null
       where findings.outcome is null or (findings.outcome_by = 'review' and $11)`,
      [at.repo, at.number, f.id, run, f.severity, f.path, f.line, f.title, f.why ?? null, f.evidence ?? null, mandatory, f.anchor ?? null],
    );
    filed += n.rowCount;
  }
  // Partial coverage is said, never waited on (legacy): the next review of the PR reads it whole.
  const partial = isMap(review.coverage) && typeof review.coverage.incomplete === "string" && review.coverage.incomplete ? review.coverage.incomplete.slice(0, 500) : null;
  await tx.query("update runs set status = 'done', posted = 'pending', partial = $2, review = $3, ended_at = now() where id = $1", [run, partial, JSON.stringify(review)]);
  const ids = Array.isArray(review.fixed) ? review.fixed.filter((x): x is string => typeof x === "string") : [];
  // Only a mandatory recheck closes a finding by seeing it gone: an advisory review never lifts a blocker.
  const closed = ids.length && mandatory && o.closes ? await tx.query("update findings set outcome = 'fixed', outcome_at = now(), outcome_reason = 'the review found it gone at the head', outcome_by = 'review' where repo = $1 and number = $2 and id = any($3) and outcome is null", [at.repo, at.number, ids]) : { rowCount: 0 };
  await markDue(tx, at);
  return { filed, fixed: closed.rowCount };
}

/** A run that could not finish, with the reason the rubric shows; its PR is reconciled (a retry after its backoff). One already settled (a newer head superseded it)
 *  stays as it is; `claimed` names the attempt's `created_at`, so a starter fails only the attempt it claimed, never one re-queued since. */
export async function failRun(tx: Tx, run: string, why: string, claimed?: string): Promise<void> {
  const said = why.slice(0, 500);
  const r = await tx.query(
    claimed === undefined
      ? "update runs set status = 'failed', why = $2, ended_at = now() where id = $1 and status in ('queued', 'running') returning repo, number"
      : "update runs set status = 'failed', why = $2, ended_at = now() where id = $1 and status = 'running' and to_char(created_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US') = $3 returning repo, number",
    claimed === undefined ? [run, said] : [run, said, claimed],
  );
  const row = r.rows[0];
  if (row) await markDue(tx, { repo: text(row.repo), number: num(row.number) });
}

/** A post's ref is `run@tries` (post.ts): the run and which send of it, so a late outcome of an earlier send settles nothing. */
const ofRef = (ref: string): { run: string; tries: number } | undefined => {
  const m = /^(.+)@(\d+)$/.exec(ref);
  return m?.[1] ? { run: m[1], tries: Number(m[2]) } : undefined;
};

/**
 * What one send of a finished review's post came to (the kernel's `call.outcome`, ref `run@tries`): delivered is GitHub's 2xx,
 * so posted; a refusal settles it refused with why (posted again after a backoff at the current head); `unknown` leaves it
 * sent-and-unsettled, for the marker on the PR to decide. Only the current send counts. The run's PR is marked due.
 */
export async function settlePost(tx: Tx, ref: string, outcome: "delivered" | "refused" | "unknown", why?: string): Promise<(Ref & { head: string }) | undefined> {
  const at = ofRef(ref);
  if (!at) return undefined;
  const r = (await tx.query(
    outcome === "delivered"
      ? "update runs set posted = 'posted' where id = $1 and post_tries = $2 and status = 'done' and posted = 'pending' returning repo, number, head"
      : outcome === "refused"
        ? "update runs set posted = 'refused', why = $3 where id = $1 and post_tries = $2 and status = 'done' and posted = 'pending' returning repo, number, head"
        : "update runs set post_claimed_at = now() - interval '1 day' where id = $1 and post_tries = $2 and status = 'done' and posted = 'pending' returning repo, number, head",
    outcome === "refused" ? [at.run, at.tries, (why ?? "GitHub refused the review").slice(0, 500)] : [at.run, at.tries],
  )).rows[0];
  if (!r) return undefined;
  const pr = { repo: text(r.repo), number: num(r.number), head: text(r.head) };
  await markDue(tx, pr);
  if (outcome === "delivered") await cover(tx, pr);
  return pr;
}

/**
 * Records `head` covered (legacy `cover`) when each mandatory review the head owes at its own moment is done, posted, whole
 * (no partial coverage) and reviewed a range starting at the merge base or another covered head; a partial one revokes it.
 * The only place an incremental review starts from.
 */
export async function cover(tx: Tx, at: Ref & { head: string }): Promise<void> {
  const pr = (await tx.query("select base_ref from prs where repo = $1 and number = $2", [at.repo, at.number])).rows[0];
  const baseRef = text(pr?.base_ref);
  const { rows } = await tx.query(
    `select distinct on (moment, engine, model, effort) moment, engine, model, effort, status, posted, partial, base_ref, review->>'base' as base, review->>'incremental_from' as since, (review->>'full') = 'true' as full
     from runs where repo = $1 and number = $2 and head = $3 and mandatory and kind not in ('oneoff') and status <> 'skipped' order by moment, engine, model, effort, created_at desc`,
    [at.repo, at.number, at.head],
  );
  if (!rows.length) return;
  const bases = new Set(rows.map((r) => text(r.base)));
  const whole = async (r: Record<string, unknown>) => r.status === "done" && r.posted === "posted" && !r.partial && text(r.base) !== "" && (r.base_ref === null || text(r.base_ref) === baseRef)
    && (r.full === true || (await tx.query("select 1 from covered where repo = $1 and number = $2 and head = $3", [at.repo, at.number, text(r.since)])).rowCount > 0);
  const each = await Promise.all(rows.map(whole));
  if (bases.size === 1 && each.every(Boolean)) {
    await tx.query("insert into covered (repo, number, head, base, base_ref) values ($1, $2, $3, $4, $5) on conflict (repo, number, head) do update set base = excluded.base, base_ref = excluded.base_ref, at = now()", [at.repo, at.number, at.head, [...bases][0], baseRef]);
  } else if (rows.some((r) => r.status === "done" && r.partial)) await tx.query("delete from covered where repo = $1 and number = $2 and head = $3", [at.repo, at.number, at.head]);
}

