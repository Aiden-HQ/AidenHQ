// The Reviews page's two drill-downs, as tools: one run with its review, findings and the PR's merge gate (`code_review_run_detail`), and a
// finished repo review's markdown report (`code_review_report`). Both read the module's rows; the report is made by code from the audit's
// stored findings, never by a model, and its repo-derived text is flattened to plain lines.
import { text, type HostApi, isMap } from "@aidenhq/core-sdk";
import { entryOf } from "./config.ts";
import { CATALOG } from "./catalog.ts";
import { SLUG } from "./findings.ts";
import { verdict } from "./rubric.ts";
import { loadConfig } from "./settings.ts";
import { factsFor } from "./state.ts";

// 12 to 16 hex digits (an id the carried-over legacy engine made may end in `-again`).
const RUN_ID = /^cr-[0-9a-f]{12,64}(-again)?$/;
const SEVERITIES = ["important", "nit", "pre_existing"] as const;
/** Primer's limit is 80,000 characters; the report keeps under it with room for its header. */
export const REPORT_MAX = 78_000;

/** One run with its review (what it came to), its findings and their outcomes and, on a gated repo, the open PR's merge gate: { id: cr-... }. */
export async function runDetail(input: unknown, ctx: HostApi) {
  const id = isMap(input) ? text(input.id) : "";
  if (!RUN_ID.test(id)) throw new Error("id is a run id (cr-...)");
  const run = (await ctx.db.query("select id, repo, number, head, moment, kind, engine, model, effort, mandatory, status, posted, why, partial, focus, created_at, started_at, ended_at from runs where id = $1", [id])).rows[0];
  if (!run) throw new Error(`no review ${id}`);
  const repo = text(run.repo), number = Number(run.number);
  const snapshot = (await ctx.db.query(
    "select rf.id, rf.severity, rf.path, rf.line, rf.title, rf.why, rf.evidence, f.outcome, f.outcome_reason from run_findings rf left join findings f on f.repo = $2 and f.number = $3 and f.id = rf.id where rf.run = $1 order by case rf.severity when 'important' then 0 when 'nit' then 1 else 2 end, rf.id",
    [id, repo, number],
  )).rows;
  // A run carried over from the legacy engine has no snapshot of what it reported: its findings are the rows attributed to it.
  const findings = snapshot.length ? snapshot : (await ctx.db.query("select id, severity, path, line, title, why, evidence, outcome, outcome_reason from findings where repo = $1 and number = $2 and run = $3 order by case severity when 'important' then 0 when 'nit' then 1 else 2 end, id", [repo, number, id])).rows;
  const cfg = await loadConfig(ctx);
  const entry = entryOf(cfg, repo);
  const pr = number > 0 ? (await ctx.db.query("select head, open from prs where repo = $1 and number = $2", [repo, number])).rows[0] : undefined;
  let gate: unknown = null;
  if (entry && pr?.open === true) {
    const head = text(pr.head);
    const facts = await ctx.db.tx((tx) => factsFor(tx, entry, { repo, number }, head, cfg.errors));
    const v = verdict(facts);
    gate = { ...v, head, open: facts.open.map((f) => ({ id: f.id, path: f.path, line: f.line, title: f.title })) };
  }
  return { run, findings, gate };
}

/** Repo-derived text as one plain line: markdown and HTML marks escaped and links defused, so it reads as the words it is. */
const flat = (s: unknown, max = 300) =>
  text(s).replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max).replace(/[\\`*_{}[\]()#+!|~&<>]/g, "\\$&").replace(/^([-=>]|\d+[.)])/, "\\$1").replace(/:\/\//g, ":&#8203;//").replace(/\bwww\./gi, "www&#8203;.");
const fence = (s: string) => {
  const ticks = "`".repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${ticks}\n${s}\n${ticks}`;
};

/** A finished repo review's report (markdown): the verdict (blocked: an important security finding; concerns: any other important one; incomplete: a run that failed, was skipped or covered part; else clean) and each reviewer's findings. { repo: owner/name, commit: the audited sha }. */
export async function report(input: unknown, ctx: HostApi): Promise<{ markdown: string; verdict: string; truncated: boolean }> {
  const repo = isMap(input) ? text(input.repo).toLowerCase() : "";
  const commit = isMap(input) ? text(input.commit) : "";
  if (!SLUG.test(repo) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error("give repo (owner/name) and commit (the full 40-character sha of the repo review)");
  const all = (await ctx.db.query("select id, engine, model, effort, status, why, partial, audit, created_at from runs where repo = $1 and number = 0 and head = $2 and kind = 'oneoff' order by created_at, id", [repo, commit])).rows;
  if (!all.length) throw new Error(`no repo review of ${repo} at ${commit.slice(0, 7)}`);
  if (all.some((r) => r.status === "queued" || r.status === "running")) throw new Error(`the repo review of ${repo} at ${commit.slice(0, 7)} hasn't finished`);
  // A target asked again (a retry of a failed audit) counts by its newest run: the older attempt is superseded.
  const newest = new Map<string, Record<string, unknown>>();
  for (const r of all) newest.set(text(r.audit) || text(r.id), r);
  const runs = [...newest.values()];
  const found = (await ctx.db.query("select rf.run, rf.id, rf.severity, rf.path, rf.line, rf.title, rf.why, rf.evidence from run_findings rf where rf.run = any($1::text[]) order by rf.run, rf.id", [runs.map((r) => text(r.id))])).rows;
  // The audit's target (a lens, or a catalog option whose lens counts) is the run's own `audit`, whatever its failure later says in `why`.
  const targetOf = (r: Record<string, unknown>) => text(r.audit);
  const lensOf = (r: Record<string, unknown>) => CATALOG.find((o) => o.id === targetOf(r))?.lens ?? targetOf(r);
  const gaps = runs.filter((r) => r.status !== "done" || r.partial).map((r) => `${targetOf(r) || text(r.engine)}: ${flat(r.partial ?? r.why ?? r.status)}`);
  const important = found.filter((f) => f.severity === "important");
  const lensFor = new Map(runs.map((r) => [text(r.id), lensOf(r)]));
  const state = important.some((f) => lensFor.get(text(f.run)) === "security") ? "blocked" : important.length ? "concerns" : gaps.length ? "incomplete" : "clean";
  const lines = [`# Repo review of ${repo} at ${commit.slice(0, 7)}`, "", `Verdict: ${state}. ${found.length} finding${found.length === 1 ? "" : "s"}, ${important.length} important.`, ""];
  if (gaps.length) lines.push("## Coverage gaps", "", ...gaps.map((g) => `- ${g}`), "");
  for (const r of runs) {
    const mine = found.filter((f) => f.run === r.id);
    lines.push(`## ${targetOf(r) || text(r.engine)} (${text(r.engine)} ${text(r.model)}, ${text(r.effort)}): ${text(r.status)}`, "");
    if (!mine.length) lines.push(r.status === "done" ? "No findings." : flat(r.why ?? r.status), "");
    for (const s of SEVERITIES) for (const f of mine.filter((x) => x.severity === s)) {
      lines.push(`- **${s.replace("_", "-")}** ${flat(f.path, 200)}:${Number(f.line)}: ${flat(f.title)}`);
      if (f.why) lines.push(`  ${flat(f.why, 600)}`);
      if (f.evidence) lines.push("", fence(text(f.evidence).slice(0, 1500)), "");
    }
    lines.push("");
  }
  const markdown = lines.join("\n");
  return markdown.length > REPORT_MAX ? { markdown: `${markdown.slice(0, REPORT_MAX)}\n\n(report cut at ${REPORT_MAX} characters)`, verdict: state, truncated: true } : { markdown, verdict: state, truncated: false };
}
