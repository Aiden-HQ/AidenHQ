// The Reviews page's drill-down, as a tool: one run with its review, findings and the PR's merge gate (`code_review_run_detail`), read
// from the module's rows.
import { text, type HostApi, isMap } from "@aidenhq/core-sdk";
import { entryOf } from "./config.ts";
import { verdict } from "./rubric.ts";
import { loadConfig } from "./settings.ts";
import { factsFor } from "./state.ts";

// 12 to 16 hex digits (an id the carried-over legacy engine made may end in `-again`).
const RUN_ID = /^cr-[0-9a-f]{12,64}(-again)?$/;

/** A reply page's size: replies stay small and page with a cursor. */
export const PAGE = 6000;
const page = (full: string, from: number) => ({ text: full.slice(from, from + PAGE), total: full.length, next_from: from + PAGE < full.length ? from + PAGE : null });

/**
 * One run with its review summarised (cost, coverage gaps, what was withheld), its findings and their outcomes and, on a gated repo, the open PR's merge
 * gate: { id: cr-... }. `review_from`: the stored review itself (the whole result as the review reported it) as text, one page from that offset.
 */
export async function runDetail(input: unknown, ctx: HostApi) {
  const id = isMap(input) ? text(input.id) : "";
  const from = isMap(input) && typeof input.review_from === "number" ? Math.max(0, Math.floor(input.review_from)) : undefined;
  if (!RUN_ID.test(id)) throw new Error("id is a run id (cr-...)");
  const row = (await ctx.db.query("select id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, posted, why, partial, review, created_at, started_at, ended_at from runs where id = $1", [id])).rows[0];
  if (!row) throw new Error(`no review ${id}`);
  const { review: stored, ...run } = row;
  const rev = reviewOf({ review: stored });
  if (from !== undefined) return { id, review: rev ? page(JSON.stringify(rev), from) : null };
  const repo = text(run.repo), number = Number(run.number);
  const snapshot = (await ctx.db.query(
    "select rf.id, rf.severity, rf.path, rf.line, rf.title, rf.why, rf.evidence, f.outcome, f.outcome_reason from run_findings rf left join findings f on f.repo = $2 and f.number = $3 and f.id = rf.id where rf.run = $1 order by case rf.severity when 'important' then 0 when 'nit' then 1 else 2 end, rf.id",
    [id, repo, number],
  )).rows;
  // A run carried over from the legacy engine has no snapshot of what it reported: its findings are the rows attributed to it.
  const filed = snapshot.length ? snapshot : (await ctx.db.query("select id, severity, path, line, title, why, evidence, outcome, outcome_reason from findings where repo = $1 and number = $2 and run = $3 order by case severity when 'important' then 0 when 'nit' then 1 else 2 end, id", [repo, number, id])).rows;
  // Each finding with the end line its review reported beyond the filed row.
  const ends = new Map((rev && Array.isArray(rev.findings) ? rev.findings.filter(isMap) : []).map((f) => [text(f.id), num(f.end_line)]));
  const findings = filed.map((f) => (ends.get(text(f.id)) ? { ...f, end_line: ends.get(text(f.id)) } : f));
  const cfg = await loadConfig(ctx);
  const entry = entryOf(cfg, repo);
  const pr = number > 0 ? (await ctx.db.query("select head, open, merged, author, split_part(coalesce(intent, ''), E'\n', 1) as title from prs where repo = $1 and number = $2", [repo, number])).rows[0] : undefined;
  let gate: unknown = null;
  if (entry && pr?.open === true) {
    const head = text(pr.head);
    const facts = await ctx.db.tx((tx) => factsFor(tx, entry, { repo, number }, head, cfg.errors));
    const v = verdict(facts);
    gate = { ...v, head, open: facts.open.map((f) => ({ id: f.id, path: f.path, line: f.line, title: f.title })) };
  }
  const cov = coverageOf(rev);
  const w = rev && isMap(rev.withheld) ? rev.withheld : undefined;
  const review = rev ? { cost_usd: typeof rev.cost_usd === "number" ? rev.cost_usd : null, ...(w ? { withheld: { important: num(w.important), nit: num(w.nit), pre_existing: num(w.pre_existing) } } : {}), coverage: { incomplete: cov.incomplete, excluded: cov.excluded, excluded_total: cov.excluded_total }, stored_chars: JSON.stringify(rev).length, more: "run detail with review_from reads the stored review itself, a page at a time" } : null;
  return { run: { ...run, ...(pr ? { pr_open: pr.open === true, pr_merged: pr.merged === true, author: text(pr.author), title: text(pr.title).slice(0, 200) } : {}), ...(typeof rev?.cost_usd === "number" ? { cost_usd: rev.cost_usd } : {}) }, review, findings, gate };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const EXCLUDED_MAX = 200;

/** The review a run stored: its object, whatever way the driver hands a jsonb back. */
const reviewOf = (r: Record<string, unknown>): Record<string, unknown> | undefined => {
  const raw = r.review;
  if (typeof raw === "string") {
    try {
      const v: unknown = JSON.parse(raw);
      return isMap(v) ? v : undefined;
    } catch {
      return undefined;
    }
  }
  return isMap(raw) ? raw : undefined;
};
const coverageOf = (rev: Record<string, unknown> | undefined) => {
  const c = rev && isMap(rev.coverage) ? rev.coverage : {};
  // The files the review left out (ignored, binary, lockfiles, generated), each with why: the first EXCLUDED_MAX, and how many in all.
  const all = (Array.isArray(c.excluded) ? c.excluded : []).filter((x): x is string => typeof x === "string");
  return { incomplete: typeof c.incomplete === "string" && c.incomplete ? c.incomplete : null, excluded: all.slice(0, EXCLUDED_MAX), excluded_total: all.length };
};
