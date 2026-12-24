#!/usr/bin/env node
// The code review recipe (check job `code-review`, kernel/src/checkjobs.ts): one review of a PR head in a credential-free box, findings JSON to
// $AIDENHQ_RESULT for the kernel to sign. Docs: docs/design/code-review.md.
// The box holds the head tree (workspace), the merge base's tree at /aidenhq-out/base, the last reviewed head's at /aidenhq-out/incremental_from
// (incremental only) and the spec at $AIDENHQ_SPEC: { repo, head, base, incremental_from, since, since_base, pr, combo }; a review is
// incremental only when `since` (the covered head) is the resolved incremental_from and the base is still `since_base`. It makes its own
// history from them (base, last reviewed head, head), and the combo's engine reviews that range with its vendor's own reviewer (engines.ts).
// Code then keeps findings at a real place in the files the scope keeps (ignore globs, binary, lockfiles and generated files are left
// out), or an important finding without a usable place as a no-line finding, dedupes, ranks, assigns stable ids and withholds nits past
// max_nits. The PR's earlier findings (the input file /aidenhq-out/previous,
// JSON { findings }) are matched by code: a finding that is the same problem as an open one (its id, or its title-based id) is not
// reported again, nor one at the anchor of an answered one. A review never closes an earlier finding: an answer or a dismissal does.
// Exit 0 with a result; 1 with none.
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { atReviewer, cap, clean, DESIGN_NOTE, hasLocation, normText, SEVERITIES, scrub } from "./findings.ts";
import type { Placed, Severity } from "./findings.ts";
import { binaryAt, changed, generatedRules, place, placeAll, scope } from "./scope.ts";
import { runEngine } from "./engines.ts";
import { comboProblem, type Combo } from "./engine-types.ts";
import { engineError, readSmall } from "./proc.ts";
import { INSTRUCTIONS, matches, PROSE } from "./tiers.ts";

export interface Spec {
  repo?: string | undefined; head: string; base: string; incremental_from: string; pr: number | string; combo: string;
  /** The covered head and the merge base its review had; empty for none. */
  since?: string | undefined; since_base?: string | undefined;
  /** The earlier findings' input (its file is /aidenhq-out/previous), empty for none. */
  previous?: string | undefined;
}
interface Result {
  addressed: boolean; version: number; repo?: string | undefined; pr: number; base: string; head: string; engine: string; model: string; effort: string;
  incremental_from: string | null; full: boolean;
  coverage: { reviewed: string[]; excluded: string[]; incomplete: string | null };
  findings: Placed[]; withheld: Record<Severity, number>; cost_usd: number;
  /** Execution failures, typed apart from the other gaps in coverage.incomplete (a run with any is recorded as failed and tried again). */
  failed: string[];
  /** A note on coverage that isn't a gap: each engine reads the change its own way, so which parts it read isn't tracked. */
  coverage_note: string;
}
const RANK: Record<Severity, number> = { important: 0, nit: 1, pre_existing: 2 };
const MAX_PRE = 5;

/** Incremental only when the covered head is an ancestor of the head (the resolved incremental_from is `since`) and the merge base is the one that review had. */
export const incremental = (spec: Spec) => !!spec.since && spec.incremental_from === spec.since && spec.base === spec.since_base;

/** The box's history: base, then (incremental) the last reviewed head, then the head. */
export function history(ws: string, out: string, spec: Spec) {
  const env = { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  const flags = ["-c", "user.name=aidenhq-review", "-c", "user.email=review@aidenhq.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"];
  const g = (args: string[], extra: Record<string, string> = {}, quiet = false) => execFileSync("git", [...flags, ...args], { cwd: ws, env: { ...env, ...extra }, encoding: "utf8", maxBuffer: 1 << 30, ...(quiet ? { stdio: ["ignore", "pipe", "ignore"] as const } : {}) }).trim();
  /** Whether any diff line git prints for `args` passes `test`: read from a file in 1 MB chunks, since a whole tree's diff can exceed a string. */
  const anyLine = (args: string[], test: (line: string) => boolean) => {
    const file = join(out, `git-${randomBytes(6).toString("hex")}`);
    try {
      const w = openSync(file, "w");
      try { execFileSync("git", [...flags, ...args], { cwd: ws, env, stdio: ["ignore", w, "ignore"] }); } finally { closeSync(w); }
      const r = openSync(file, "r"), buf = Buffer.alloc(1 << 20);
      try {
        let rest = "", n: number;
        while ((n = readSync(r, buf, 0, buf.length, null)) > 0) {
          const lines = (rest + buf.toString("utf8", 0, n)).split("\n");
          rest = lines.pop()!;
          if (lines.some(test)) return true;
          // One huge diff line: judged so far, then kept as its kind (an added line "+ ", else "  ") and its last 4 KB, so text across the cut is still seen.
          if (rest.length > 1 << 20) {
            if (test(rest)) return true;
            rest = (rest.startsWith("+") && !rest.startsWith("+++") ? "+ " : "  ") + rest.slice(-4096);
          }
        }
        return test(rest);
      } finally { closeSync(r); }
    } finally { rmSync(file, { force: true }); }
  };
  const commit = (tree: string | undefined, msg: string) => {
    g(["add", "-A", "-f"], tree ? { GIT_WORK_TREE: tree } : {});
    g(["commit", "-q", "--allow-empty", "--no-verify", "-m", msg]);
    return g(["rev-parse", "HEAD"]);
  };
  g(["init", "-q", "."]);
  // The repo's .gitattributes are the PR's to write (they could mark code binary, set filters or rewrite line ends): the box's info/attributes, which outranks them, restores git's defaults (binary only by content, no filter, no conversion).
  writeFileSync(join(ws, ".git", "info", "attributes"), "* !binary !diff !text !eol !filter !merge !working-tree-encoding\n");
  const base = existsSync(join(out, "base")) ? commit(join(out, "base"), "base") : undefined;
  const from = incremental(spec) && existsSync(join(out, "incremental_from")) ? commit(join(out, "incremental_from"), "last reviewed head") : undefined;
  // A fresh index for the head: what the earlier commits staged from other trees must not linger.
  g(["read-tree", "--empty"]);
  const head = commit(undefined, "head");
  const b = base ?? head; // the base is the head itself (an empty PR)
  const f = !incremental(spec) ? b : spec.since === spec.head ? head : from ?? b;
  /** A file at a commit, or undefined when that commit has none (an optional file: absence is normal, any other failure still throws). */
  const at = (rev: string, path: string) => {
    // Only this probe is silent: git's "fatal: path ... does not exist" would land in the check's log, whose tail is the failure's summary.
    try { g(["cat-file", "-e", `${rev}:${path}`], {}, true); } catch { return undefined; }
    return g(["show", `${rev}:${path}`]);
  };
  return { base: b, from: f, head, git: (args: string[]) => g(args), at, anyLine };
}


const words = (t: string) => new Set(t.toLowerCase().replace(/\[r:[^\]]*\]/g, " ").split(/\W+/).filter((w) => w.length > 2));
/** One finding per problem (same file and either the same line and severity, or lines within 3 and titles mostly alike: the
 * higher severity, the longer text), ranked. No-line findings never merge merely because both have no path and line 0: only
 * an identical title/explanation (`alt`) collapses them. */
export function dedupe(findings: Placed[]) {
  const kept: Placed[] = [];
  for (const f of [...findings].sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.why.length - a.why.length)) {
    const similar = (k: Placed) => {
      const a = words(k.title), b = words(f.title);
      const inter = [...a].filter((w) => b.has(w)).length;
      return inter / Math.max(1, new Set([...a, ...b]).size) >= 0.5;
    };
    const same = kept.find((k) => k.alt === f.alt || (hasLocation(k) && hasLocation(f) && ((k.path === f.path && k.line === f.line && k.severity === f.severity) || (k.path === f.path && Math.abs(k.line - f.line) <= 3 && similar(k)))));
    if (!same) kept.push(f);
  }
  return kept.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.path.localeCompare(b.path) || a.line - b.line);
}

export function withhold(findings: Placed[], maxNits = 5) {
  const withheld = { important: 0, nit: 0, pre_existing: 0 };
  const count = { nit: 0, pre_existing: 0 };
  const kept = findings.filter((f) => {
    if (f.severity === "important") return true;
    const limit = f.severity === "nit" ? maxNits : MAX_PRE;
    if (++count[f.severity] <= limit) return true;
    withheld[f.severity]++;
    return false;
  });
  return { kept, withheld };
}

/** The whole review from the spec, the head checkout `ws` and the out folder; `run` is the engine (tests fake it). */
export async function review({ spec, ws, out, run: engine = runEngine }: { spec: Spec; ws: string; out: string; run?: typeof runEngine }) {
  // as: parsed JSON read as its declared shape; its fields are used through defaults and checks
  const combo = JSON.parse(spec.combo) as Combo;
  const problem = comboProblem(combo);
  if (problem) throw new Error(`combo: ${problem}`);
  const h = history(ws, out, spec);
  const full = h.from === h.base;
  // What the PR changes against its merge base (not just since the last reviewed head): generated paths it touches are gaps.
  const prChanged = new Set(h.git(["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", "-z", h.base, "HEAD"]).split("\0").filter(Boolean));
  // No .gitattributes at the base declares no generated files.
  const declared = generatedRules(h.at(h.base, ".gitattributes") ?? "");
  // A file this PR adds is never left out by that declaration: it is for what the repo already had, never a place to hide new code.
  const added = new Set(h.git(["-c", "core.quotePath=false", "diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", h.base, "HEAD"]).split("\0").filter(Boolean));
  const { reviewed, excluded } = scope(changed(h.git, h.from), combo.ignore ?? [], prChanged, declared, added);
  const mine = scope([...prChanged].map((path) => ({ path, added: 0, removed: 0, binary: false })), combo.ignore ?? [], prChanged, declared, added);
  const reviewedSet = new Set(reviewed), own = new Set(mine.reviewed), left = new Set([...excluded, ...mine.excluded].map((e) => e.path));
  // Text addressed to a reviewer anywhere in the change: a docs-only change holding it is not demoted to design notes.
  const addressed = h.anyLine(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--text", h.from, "HEAD"], atReviewer);
  const gaps: string[] = [];
  const previous = (() => {
    const text = (existsSync(join(out, "previous")) ? readSmall(join(out, "previous"), 4 << 20) : "")?.trim();
    if (!text) return [];
    try {
      const j = JSON.parse(text);
      // as: an untyped JSON value read for the fields this code uses; each is checked where it is used
      return (Array.isArray(j?.findings) ? j.findings : []) as Record<string, unknown>[];
    } catch { gaps.push("earlier findings were unreadable, so a finding this review repeats may be posted again"); return []; }
  })()
    .filter((f) => f && typeof f.id === "string" && /^[0-9a-f]{16}$/.test(f.id) && typeof f.path === "string")
    // as: narrowed by the includes check on this line or above
    .map((f) => ({ id: f.id as string, severity: (SEVERITIES.includes(f.severity as string) ? f.severity : "pre_existing") as Severity, path: f.path as string, title: cap(f.title, 120), gating: f.gating === true,
      answered: typeof f.answered === "string" && f.answered.trim() !== "", anchor: typeof f.anchor === "string" && /^[0-9a-f]{16}$/.test(f.anchor) ? f.anchor : undefined }));
  const reported = new Map(previous.filter((f) => !f.answered).map((f) => [f.id, f]));
  const answered = previous.filter((f) => f.answered);
  const known = new Set(previous.map((f) => f.id));
  const result: Result = {
    addressed, version: 1, repo: spec.repo, pr: Number(spec.pr), base: spec.base, head: spec.head, engine: combo.engine, model: combo.model, effort: combo.effort,
    incremental_from: full ? null : spec.incremental_from, full,
    coverage: { reviewed, excluded: excluded.map((e) => `${e.path} (${e.why})`), incomplete: null },
    findings: [], failed: [], withheld: { important: 0, nit: 0, pre_existing: 0 }, cost_usd: 0,
    coverage_note: `${combo.engine} reads the change its own way, so which parts it read isn't tracked`,
  };
  const hidden = excluded.filter((e) => e.gap);
  if (hidden.length) gaps.push(`${hidden.length} changed file${hidden.length > 1 ? "s" : ""} got no findings pass (${hidden.slice(0, 5).map((e) => `${e.path}: ${e.why}`).join("; ")}${hidden.length > 5 ? "; …" : ""})`);
  if (!reviewed.length) {
    // Nothing to review is no gap; a hiding place the change adds is.
    result.coverage.incomplete = gaps.join("; ") || null;
    return bound(result);
  }

  const scratch = mkdtempSync(join(out, "home", "review-"));
  const minutes = Number(process.env.REVIEW_MINUTES || 40);
  const r = scrub(await engine(combo.engine, { model: combo.model, effort: combo.effort, root: ws, base: h.from, head: h.head, trusted: h.base, minutes, scratch }).catch((e) => ({ findings: [], cause: engineError(e) })));
  if (r.cause) throw new Error(r.cause);
  if (r.incomplete) gaps.push(r.incomplete);
  const root = ws.replace(/\/$/, "");
  const { kept: cleaned, dropped } = clean(r.findings, root);
  // A no-line finding may name a file the PR does not change: apply the same scope exclusions to its path.
  const named = scope([...new Set(cleaned.map((f) => f.path).filter((p) => p !== ""))].map((path) => ({ path, added: 0, removed: 0, binary: binaryAt(ws, path, h.head) })), combo.ignore ?? [], prChanged, declared, added);
  const { placed } = place(cleaned, ws, reviewedSet, own, new Set([...left, ...named.excluded.map((e) => e.path)]), h.head);
  if (dropped) gaps.push(`${dropped} important finding${dropped === 1 ? "" : "s"} had no readable title`);
  // A candidate is the same problem as an open finding only on the same file at no higher severity (a new important one of a mandatory
  // review only a gating one), when its id or title-based id (`alt`) is that finding's. An answered finding's anchor stays answered for findings no more severe than it.
  const restates = (f: Placed, id: string) => {
    const p = reported.get(id);
    return !!p && p.path === f.path && RANK[p.severity] <= RANK[f.severity] && (f.severity !== "important" || !combo.mandatory || p.gating);
  };
  // A PR that is only documents (docs plans, specs, designs) never has an important finding (below), so an earlier answer is
  // compared at the severity a finding is stored with there.
  const proseOnly = !addressed && prChanged.size > 0 && [...prChanged].every((p) => matches(p, PROSE) && !matches(p, INSTRUCTIONS));
  const stored = (f: Placed): Severity => (proseOnly && f.severity === "important" ? "pre_existing" : f.severity);
  const repeats = (f: Placed) => restates(f, f.alt) || (restates(f, f.id) && normText(reported.get(f.id)?.title ?? "") === normText(f.title)) || answered.some((a) => RANK[a.severity] <= RANK[stored(f)] && (a.anchor ? a.anchor === f.anchor : a.path === f.path && normText(a.title) === normText(f.title)));
  let candidates = dedupe(placed).filter((f) => !repeats(f));
  // A candidate's id is its alt where it collides with another candidate of this run, or with an earlier finding it does not repeat.
  const count = new Map<string, number>();
  for (const f of candidates) count.set(f.id, (count.get(f.id) ?? 0) + 1);
  candidates = candidates.map((f) => (count.get(f.id)! > 1 || known.has(f.id) ? { ...f, id: f.alt } : f));
  // A PR that is only documents (docs plans, specs, designs) never has an important finding: at most 3 become design notes (pre_existing, never gating, marked in its why; the summary lists them apart), the rest nits. Guidance files and skills are behaviour, not prose.
  if (proseOnly) {
    let notes = 0;
    candidates = candidates.map((f) => (f.severity !== "important" ? f : notes++ < 3 ? { ...f, severity: "pre_existing" as const, why: `${DESIGN_NOTE}${f.why}` } : { ...f, severity: "nit" as const }));
  }
  const { kept, withheld } = withhold(candidates, Number.isInteger(combo.max_nits) ? combo.max_nits! : 5);
  // An important finding is never withheld (it gates once stored): the cap of 100 drops the others.
  const imp = kept.filter((f) => f.severity === "important"), rest = kept.filter((f) => f.severity !== "important");
  const room = Math.max(0, 100 - imp.length);
  // Where each can sit on the pull request, from its own diff (merge base to head): the post places it there with no read of the code host.
  result.findings = placeAll(h.git, h.base, [...imp, ...rest.slice(0, room)]);
  // as: narrowed by the includes check on this line or above
  for (const k of Object.keys(withheld) as Severity[]) result.withheld[k] += withheld[k];
  for (const f of rest.slice(room)) result.withheld[f.severity]++;
  result.coverage.incomplete = gaps.length ? gaps.join("; ") : null;
  return bound(result);
}

/** The result within the kernel's RESULT_MAX (256 KB): long lists cut, then the lowest-ranked findings withheld, importants last (their texts cut short first), so a real problem reaches the service and gates. Only when even that can't fit are the last importants withheld and the review marked incomplete: an oversize result would lose all. */
export function bound(result: Result, max = 200_000) {
  const cov = result.coverage;
  // The post takes at most 500 characters of it (schemas/post.json): a long list of gaps is cut, never the post refused.
  const gap = (t?: string | undefined) => { const g = [cov.incomplete, t].filter(Boolean).join("; "); cov.incomplete = g.length > 500 ? `${g.slice(0, 497)}…` : g || null; };
  // Each list keeps at most 500 paths and 30 KB of them (long nested paths), so the lists alone never fill the result.
  for (const k of ["reviewed", "excluded"] as const) {
    const list = cov[k];
    if (!list) continue;
    let n = 0, bytes = 0;
    while (n < Math.min(500, list.length) && (bytes += Buffer.byteLength(JSON.stringify(list[n]!)) + 1) <= 30_000) n++;
    if (n === list.length) continue;
    cov.incomplete = [cov.incomplete, `${list.length - n} more ${k} files not listed`].filter(Boolean).join("; ");
    cov[k] = list.slice(0, n);
  }
  gap();
  // Sizes summed, not the whole result restringified per finding ; 600 bytes of room for the counts' digits and the note.
  const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x)) + 1;
  let total = size(result) + 600;
  const withhold = (all: boolean) => {
    for (let i = result.findings.length - 1; i >= 0 && total > max; i--) {
      const f = result.findings[i]!;
      if (!all && f.severity === "important") continue;
      total -= size(f);
      result.findings.splice(i, 1);
      result.withheld[f.severity]++;
    }
  };
  withhold(false);
  if (total > max) {
    for (const f of result.findings) Object.assign(f, { why: cap(f.why, 300) });
    total = size(result) + 600;
  }
  const before = result.withheld.important;
  withhold(true);
  if (result.withheld.important > before) gap(`${result.withheld.important - before} important findings left out to fit the result`);
  return result;
}

/** A failed review as the check's verdict and result: the summary the receipt can carry, and the whole error the module stores as the run's reason. Undefined when the out folder refuses the verdict. */
export function writeFailure(out: string, e: unknown): string | undefined {
  const text = `code-review: no review: ${engineError(e)}`;
  const summary = fit(text, 55_000, (s) => ({ verdict: "fail", ran: true, summary: s }));
  // ignore: an out folder that cannot take the verdict leaves the log as the only summary
  try { writeFileSync(join(out, "verdict.json"), JSON.stringify({ verdict: "fail", ran: true, summary })); } catch { return undefined; }
  // ignore: without this file the receipt summary still carries the error's head
  try { writeFileSync(join(out, "result.json"), JSON.stringify({ failure: fit(text, 150_000, (s) => ({ failure: s })) })); } catch {}
  return summary;
}

/** Cut a text to fit the file the launcher reads, keeping its head, where the provider tags are. */
function fit(text: string, max: number, wrap: (t: string) => unknown): string {
  let out = text;
  while (Buffer.byteLength(JSON.stringify(wrap(out))) > max && out.length > 1) out = `${out.slice(0, Math.floor((out.length - 1) * 0.9))}…`;
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const specFile = process.env.AIDENHQ_SPEC, resultFile = process.env.AIDENHQ_RESULT;
  const out = specFile ? dirname(specFile) : process.cwd();
  try {
    const spec = JSON.parse(readFileSync(specFile!, "utf8"));
    const r = await review({ spec, ws: process.cwd(), out });
    writeFileSync(resultFile!, JSON.stringify(r));
    console.error(`code-review: ${r.findings.length} findings (${r.coverage.reviewed.length} files reviewed${r.coverage.incomplete ? `; incomplete: ${r.coverage.incomplete}` : ""})`);
  } catch (e) {
    const summary = writeFailure(out, e);
    console.error(summary ?? `code-review: no review: ${engineError(e)}`);
    process.exit(summary === undefined ? 1 : 0);
  }
}
