// Code review's rows, read as the rubric's facts and written as reviews finish. Every function takes one transaction.
import { createHash } from "node:crypto";
import { text, type HostApi, isMap } from "@aidenhq/core-sdk";
import { label, rowAuthorKind, tierOf, tierStamp, type Combo, type Entry, type Moment } from "./config.ts";
import { UNCONFIRMED, type Facts, type OpenFinding, type Run } from "./rubric.ts";

export type Tx = { query: HostApi["db"]["query"] };
export type Ref = { repo: string; number: number };

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));
// Postgres hands a timestamptz back as a Date; `String(Date)` would drop its milliseconds and tie same-second attempts.
const time = (v: unknown): number => (v instanceof Date ? v.getTime() : new Date(String(v)).getTime());

/** One review run's id: the same head, moment and combo give the same id, so a replayed event queues nothing twice. */
export const runId = (r: Ref & { head: string; moment: Moment; kind: string }, c: { engine: string; model: string; effort: string; mandatory?: boolean }) =>
  `cr-${createHash("sha256").update(JSON.stringify([r.repo, r.number, r.head, r.moment, r.kind, label(c), c.mandatory === true])).digest("hex").slice(0, 16)}`;

function runOf(r: Record<string, unknown>): Run {
  const posted = r.posted === "pending" || r.posted === "posted" || r.posted === "refused" ? r.posted : null;
  const status = r.status === "queued" || r.status === "running" || r.status === "done" || r.status === "failed" || r.status === "skipped" ? r.status : "failed";
  return {
    id: text(r.id),
    engine: r.engine === "codex" || r.engine === "claude-code" || r.engine === "codegenie" || r.engine === "codex-native" ? r.engine : "codex",
    model: text(r.model), effort: text(r.effort), moment: r.moment === "push" ? "push" : "open", head: text(r.head), status, posted,
    why: typeof r.why === "string" ? r.why : null, partial: typeof r.partial === "string" ? r.partial : null, created: time(r.created_at),
  };
}

/** A PR's on_push rounds over its whole life: its pushed heads with an automatic push review that finished, or whose retry (`aiden review`, the tick) did. A head with a run still going never counts. */
export async function pushRounds(tx: Tx, p: Ref): Promise<number> {
  const { rows } = await tx.query(
    `select count(*)::int as n from (
       select head from runs where repo = $1 and number = $2 and kind in ('auto', 'command') and moment = 'push'
       group by head having bool_or(kind = 'auto') and bool_and(status in ('done', 'failed') or kind = 'command') and bool_or(status = 'done')) h`,
    [p.repo, p.number],
  );
  return num(rows[0]?.n);
}

/** The pushed heads of a PR with an automatic push review queued, running or finished: the rounds spent or in flight. A head whose push batch a newer head superseded (any of it skipped) holds none, as pushRounds counts it. */
export async function reservedRounds(tx: Tx, p: Ref): Promise<number> {
  const { rows } = await tx.query("select count(*)::int as n from (select head from runs where repo = $1 and number = $2 and kind = 'auto' and moment = 'push' group by head having bool_and(status <> 'skipped')) h", [p.repo, p.number]);
  return num(rows[0]?.n);
}

/** The facts the rubric judges a PR head by. `entry` is the repo's config (undefined: not watched). */
export async function factsFor(tx: Tx, entry: Entry | undefined, p: Ref, head: string, configErrors: string[] = []): Promise<Facts> {
  if (!entry) return { watched: false, configErrors, head, rounds: 0, runs: [], open: [] };
  const pr = (await tx.query("select head, author, association, own, fork, tier, tier_head, tier_config from prs where repo = $1 and number = $2", [p.repo, p.number])).rows[0];
  const t = pr && pr.tier_head === head && pr.tier_config === tierStamp(entry, rowAuthorKind(pr)) ? tierOf(entry, text(pr.tier)) : undefined;
  const runs = (await tx.query("select * from runs where repo = $1 and number = $2 and mandatory and kind <> 'oneoff'", [p.repo, p.number])).rows.map(runOf);
  // A finding gates when an important one a mandatory, posted run found is still open.
  const open: OpenFinding[] = (await tx.query(
    `select f.id, f.title, f.path, f.line from findings f join runs r on r.id = f.run
     where f.repo = $1 and f.number = $2 and f.outcome is null and f.severity = 'important' and r.mandatory and r.posted = 'posted'
     order by f.id`,
    [p.repo, p.number],
  )).rows.map((r) => ({ id: text(r.id), title: text(r.title), path: text(r.path), line: num(r.line) }));
  return { watched: true, seen: pr ? text(pr.head) : undefined, head, ...(t ? { tier: t } : {}), rounds: await pushRounds(tx, p), runs, open };
}

export type Finding = { id: string; severity: "important" | "nit" | "pre_existing"; path: string; line: number; title: string; why?: string; evidence?: string };

const SEVERITIES = ["important", "nit", "pre_existing"] as const;
const finding = (v: unknown): Finding | undefined => {
  if (!isMap(v)) return undefined;
  const severity = SEVERITIES.find((s) => s === v.severity);
  if (!severity || typeof v.id !== "string" || typeof v.path !== "string" || typeof v.title !== "string") return undefined;
  return { id: v.id, severity, path: v.path, line: typeof v.line === "number" ? v.line : 0, title: v.title.slice(0, 300), ...(typeof v.why === "string" ? { why: v.why.slice(0, 4000) } : {}), ...(typeof v.evidence === "string" ? { evidence: v.evidence.slice(0, 4000) } : {}) };
};

/** A finished review: the run is done and awaiting its post; its findings are filed (a finding still open stays one row, a closed one stays closed); the ones it says it saw fixed close. */
export async function recordReview(tx: Tx, run: string, review: unknown, o: { closes: boolean; check?: string } = { closes: true }): Promise<{ filed: number; fixed: number }> {
  const r = (await tx.query("select repo, number, status, check_id from runs where id = $1 for update", [run])).rows[0];
  if (!r) throw new Error(`no review run ${run}`);
  // Only a run still waiting on this check records it: one already done, failed, superseded by a newer head, or queued again
  // with another check (its head came back) records nothing.
  if (r.status !== "running" || (o.check !== undefined && r.check_id !== o.check)) return { filed: 0, fixed: 0 };
  if (!isMap(review) || !Array.isArray(review.findings)) throw new Error("a review result has a findings list");
  const at = { repo: text(r.repo), number: num(r.number) };
  const mandatory = (await tx.query("select mandatory from runs where id = $1", [run])).rows[0]?.mandatory === true;
  let filed = 0;
  for (const f of review.findings.flatMap((x) => finding(x) ?? [])) {
    await tx.query("insert into run_findings (run, id, severity, path, line, title, why, evidence) values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing", [run, f.id, f.severity, f.path, f.line, f.title, f.why ?? null, f.evidence ?? null]);
    const n = await tx.query(
      `insert into findings (repo, number, id, run, severity, path, line, title, why, evidence) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (repo, number, id) do update set run = case when $11 then excluded.run else findings.run end, severity = case when $11 then excluded.severity else findings.severity end, path = case when $11 then excluded.path else findings.path end,
         line = case when $11 then excluded.line else findings.line end where findings.outcome is null`,
      [at.repo, at.number, f.id, run, f.severity, f.path, f.line, f.title, f.why ?? null, f.evidence ?? null, mandatory],
    );
    filed += n.rowCount;
  }
  const ids = Array.isArray(review.fixed) ? review.fixed.filter((x): x is string => typeof x === "string") : [];
  // Only a mandatory recheck closes a finding by seeing it gone: an advisory review never lifts a blocker.
  const closed = ids.length && mandatory && o.closes ? await tx.query("update findings set outcome = 'fixed', outcome_at = now(), outcome_reason = 'the review found it gone at the head', outcome_by = 'review' where repo = $1 and number = $2 and id = any($3) and outcome is null", [at.repo, at.number, ids]) : { rowCount: 0 };
  // A review that had to drop important findings (its verifier did not finish, or the result was cut to fit) did not finish: the
  // gate waits on it as a failed run, never passes the head as clean.
  const lost = isMap(review.withheld) ? num(review.withheld.important) || 0 : 0;
  if (lost > 0) await tx.query("update runs set status = 'failed', why = $2, review = $3, ended_at = now() where id = $1", [run, `the review withheld ${lost} important finding${lost === 1 ? "" : "s"}: it did not finish`, JSON.stringify(review)]);
  else {
    // Partial coverage is said, never waited on (legacy): the next review of the PR reads it whole.
    const partial = isMap(review.coverage) && typeof review.coverage.incomplete === "string" && review.coverage.incomplete ? review.coverage.incomplete.slice(0, 500) : null;
    await tx.query("update runs set status = 'done', posted = 'pending', partial = $2, review = $3, ended_at = now() where id = $1", [run, partial, JSON.stringify(review)]);
  }
  return { filed, fixed: closed.rowCount };
}

/** A run that could not finish (past its retries), with the reason the rubric shows. One already settled (a newer head superseded it)
 *  stays as it is; `claimed` names the attempt's `created_at`, so a starter fails only the attempt it claimed, never one re-queued since. */
export async function failRun(tx: Tx, run: string, why: string, claimed?: string): Promise<void> {
  const said = why.slice(0, 500);
  await tx.query(
    claimed === undefined
      ? "update runs set status = 'failed', why = $2, ended_at = now() where id = $1 and status in ('queued', 'running')"
      : "update runs set status = 'failed', why = $2, ended_at = now() where id = $1 and status = 'running' and to_char(created_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US') = $3",
    claimed === undefined ? [run, said] : [run, said, claimed],
  );
}

/**
 * What the post of a finished review came to: posted, or refused with the reason (false when no post was waiting: a replayed
 * receipt). Only a review recorded from a verified receipt is posted. An outcome that arrives after the unconfirmed bound still
 * settles it: delivered marks it posted (the post landed, its findings gate), and a definite refusal replaces the unconfirmed why
 * so heal may retry that head.
 */
export async function settlePost(tx: Tx, run: string, state: "posted" | "refused", why?: string): Promise<boolean> {
  const r = await tx.query(
    "update runs set posted = $2, why = case when $2 = 'posted' then $3 else coalesce($3, why) end where id = $1 and status = 'done' and receipt is not null and (posted = 'pending' or (posted = 'refused' and why = $4))",
    [run, state, why?.slice(0, 500) ?? null, UNCONFIRMED],
  );
  return r.rowCount > 0;
}

/** How long a finished review's post waits for the host's word on it: past this the outcome never came, so the run is refused as unconfirmed and stops holding the merge gate. */
export const POST_CONFIRM_MS = 15 * 60_000;

/**
 * The PR's posts that were handed to GitHub but whose outcome never arrived: settled to refused once the bound has passed since
 * the post was claimed, so the gate stops waiting on them. A post that may have landed is never re-sent at that head; heal only
 * reviews a newer one. The count settled.
 */
export async function expirePost(tx: Tx, p: Ref, ageMs = POST_CONFIRM_MS): Promise<number> {
  const r = await tx.query(
    `update runs set posted = 'refused', why = $3 where repo = $1 and number = $2 and mandatory and kind <> 'oneoff'
       and status = 'done' and posted = 'pending' and receipt is not null and post_position is not null and post_claimed_at is not null
       and post_claimed_at < now() - ($4::double precision * interval '1 millisecond')`,
    [p.repo, p.number, UNCONFIRMED, ageMs],
  );
  return r.rowCount;
}

/** The repo, PR number and head a run reviews (undefined for an unknown run). */
export async function runHead(tx: Tx, run: string): Promise<(Ref & { head: string }) | undefined> {
  const r = (await tx.query("select repo, number, head from runs where id = $1", [run])).rows[0];
  return r ? { repo: text(r.repo), number: num(r.number), head: text(r.head) } : undefined;
}
