// A recorded review as one GitHub review post, rendered in code from the run's own stored findings: nothing an agent says
// reaches the post. The findings came from a model that read untrusted pull request text, so every string goes through
// `plain`, and only this file writes the markers (run, finding, counts) that other code reads back. The github tool's own
// args step scrubs credentials and instance details and appends the signature.
import { createHash } from "node:crypto";
import { text, type HostApi, isMap } from "@aidenhq/core-sdk";
import type { CallEffect } from "./status.ts";

const ICON = { important: "\u{1F534}", nit: "\u{1F7E1}", pre_existing: "\u{1F7E3}" } as const;
// The github tool takes at most 50 line comments.
const COMMENTS_MAX = 50;
const LISTED_MAX = 4;
// The tool refuses a body over 60,000 characters.
const BODY_MAX = 59_000;

type Sev = keyof typeof ICON;
export type Stored = { id: string; severity: Sev; path: string; line: number; title: string; why: string; evidence: string };
export type PostArgs = { repo: string; number: number; commit_id: string; event: "comment"; body: string; comments?: { finding: string; path: string; line: number; body: string }[] };

/** Model text made inert in a GitHub comment: control characters dropped, `<` escaped (no forged marker or tag), brackets, `://` and `www.` written as entities (no link, image or autolink in any spelling), every `@name` an entity so nobody is pinged (the github tool's scrub keeps entities and strips invisible characters). */
export function plain(s: string, max: number): string {
  const t = s
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
    .replace(/</g, "&lt;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;")
    .replace(/:\/\//g, ":&#47;&#47;")
    .replace(/\bwww\./gi, "www&#46;")
    .replace(/@(?=[A-Za-z0-9_-])/g, "&#64;")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
const code = (s: string) => `\`${s.replace(/[`\r\n]/g, "")}\``;
const fence = (s: string) => {
  const f = "`".repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${f}\n${s}\n${f}`;
};

/** The new-side line numbers a patch shows (where a line comment may land). */
export function diffLines(patch: string): Set<number> {
  const out = new Set<number>();
  let at = 0;
  for (const l of patch.split("\n")) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) at = Number(h[1]);
    else if (at && (l.startsWith("+") || l.startsWith(" "))) out.add(at++);
  }
  return out;
}

/** What a reader sees under a finding: its failure scenario alone when the model gave one (a plain account of what goes wrong, the way legacy posted it), else its reasoning. */
export function whyOf(why: string): string {
  const s = /^\W*failure scenario\W*:\**[ \t]*(.+)$/im.exec(why)?.[1]?.trim();
  return s && /\p{L}{2,}/u.test(s) ? `Failure scenario: ${s}` : why;
}

const block = (f: Stored) => `<details><summary>${ICON.important} ${plain(f.title, 160)} ${code(`${f.path}:${f.line}`)}</summary>\n\n${plain(whyOf(f.why), 800)}\n\nAnswer in a PR comment: ${code(`fixed: ${f.id} what changed`)} (or \`disputed\`, \`by design\`, \`won't fix\` with the reason)\n\n</details>`;

function comment(f: Stored, run: string): string {
  const evidence = f.evidence.slice(0, 500);
  return [
    `<!-- aidenhq-review-run: ${run} -->`,
    `<!-- aidenhq-finding: ${f.id} -->`,
    `${ICON[f.severity]} **Important:** ${plain(f.title, 200)}`,
    "",
    `<details><summary>Why flagged</summary>\n\n${plain(whyOf(f.why), 800)}${evidence ? `\n\n${fence(plain(evidence, 500))}` : ""}\n\n</details>`,
  ].join("\n");
}

const TIER = { skip: ["\u26AA", "Skip"], trivial: ["\u{1F7E2}", "Trivial"], standard: ["\u{1F535}", "Standard"], sensitive: ["\u{1F7E0}", "Sensitive"] } as const;
const COMMANDS = "`aiden review` (or `aiden recheck`) reviews again · `aiden why <question>` asks about a review, in its thread · `fixed: <id> what changed` answers a finding";

/** The model's name as people say it: the part after the slash, `gpt-6.2-sol` as "GPT 6.2 Sol". */
export function modelName(model: string): string {
  const words = (model.split("/").pop() ?? model).replace(/^~/, "").split(/[-_]/).filter((w) => w && !/^(claude|latest)$/i.test(w));
  const name = words.map((w) => (/^gpt$/i.test(w) ? "GPT" : /^deepseek$/i.test(w) ? "DeepSeek" : w[0]!.toUpperCase() + w.slice(1))).join(" ");
  return plain(name || model, 80);
}

/** Where a line comment sits in the pull request's Files tab: GitHub's own anchor (the path's SHA-256, then the new-side line), so a table row can link its finding before the comment exists. */
const diffLink = (repo: string, number: number, f: Stored) => `https://github.com/${repo}/pull/${number}/files#diff-${createHash("sha256").update(f.path).digest("hex")}R${f.line}`;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

const tierOf = (v: string) => (v === "skip" || v === "trivial" || v === "standard" || v === "sensitive" ? v : undefined);
export type Review = { repo: string; number: number; head: string; run: string; partial: string | null; gated: boolean; model?: string; effort?: string; tier?: keyof typeof TIER | null; tierWhy?: string; first?: boolean; since?: string | null };

/** The review's one post: the important findings as a table (each on a changed line links its comment), the ones off the diff also explained below, and the smaller notes counted (they stay on the board). */
export function render(r: Review, findings: Stored[], lines: ReadonlyMap<string, ReadonlySet<number>>): PostArgs {
  const important = findings.filter((f) => f.severity === "important");
  const placed = important.filter((f) => f.path.length <= 500 && lines.get(f.path)?.has(f.line)).slice(0, COMMENTS_MAX);
  const ids = new Set(placed.map((f) => f.id));
  const loose = important.filter((f) => !ids.has(f.id));
  const smaller = findings.length - important.length;
  const counts = { important: important.length, nit: findings.filter((f) => f.severity === "nit").length, pre_existing: findings.filter((f) => f.severity === "pre_existing").length };
  const headline = important.length ? `${ICON.important} ${important.length} important` : r.partial ? "⚠️ Incomplete review" : "✅ No important findings";
  const blocks = !r.gated ? "" : important.length ? " · **blocks the merge** until each important one is fixed or answered" : " · doesn't block the merge";
  const row = (f: Stored) => {
    const t = cell(plain(f.title, 160));
    return `| ${ICON.important} | ${ids.has(f.id) ? `[${t}](${diffLink(r.repo, r.number, f)})` : t} | ${code(`${f.path.split("/").pop()}:${f.line}`)} |`;
  };
  const risk = r.tier ? `Risk: ${TIER[r.tier][0]} **${TIER[r.tier][1]}**${r.tierWhy ? ` · ${plain(r.tierWhy.replace(/[`\r\n]/g, " "), 300).replace(/[\\*_~]/g, "\\$&")}` : ""}` : "";
  const body = [
    `<!-- aidenhq-review: ${JSON.stringify(counts)} -->`,
    `<!-- aidenhq-review-run: ${r.run} -->`,
    `### Aiden review${r.model ? ` · ${modelName(r.model)}${r.effort ? ` (${plain(r.effort, 20)})` : ""}` : ""}`,
    ...(risk ? ["", risk] : []),
    "",
    `${headline}${blocks}`,
    ...(smaller ? ["", `${smaller} smaller ${smaller === 1 ? "note" : "notes"} on the board's Reviews page, not posted here.`] : []),
    ...(r.partial ? ["", `> **Partial review:** ${plain(r.partial, 300)}. Comment \`aiden review\` to review it again.`] : []),
    ...(important.length ? ["", ["| | Finding | Where |", "|---|---|---|", ...important.map(row)].join("\n")] : []),
    ...loose.slice(0, LISTED_MAX).flatMap((f) => ["", block(f)]),
    ...(loose.length > LISTED_MAX ? ["", `${loose.length - LISTED_MAX} more: ${loose.slice(LISTED_MAX, LISTED_MAX + 20).map((f) => `${plain(f.title, 100)} ${code(`${f.path}:${f.line}`)} ${code(f.id)}`).join(" · ")}${loose.length > LISTED_MAX + 20 ? `, and ${loose.length - LISTED_MAX - 20} more on the board's Reviews page` : ""}`] : []),
    ...(r.first ? ["", `<details><summary>Commands</summary>\n\n${COMMANDS}\n\n</details>`] : []),
    "",
    `<sub>${code(r.head.slice(0, 7))} · ${r.since ? `changes since ${code(r.since.slice(0, 7))}` : "whole PR"}</sub>`,
  ].join("\n").slice(0, BODY_MAX);
  return { repo: r.repo, number: r.number, commit_id: r.head, event: "comment", body, ...(placed.length ? { comments: placed.map((f) => ({ finding: f.id, path: f.path, line: f.line, body: comment(f, r.run) })) } : {}) };
}

/** The new-side lines of each changed file with a patch, read as the github reader gives them; a read that fails leaves every finding in the body, which still posts. */
async function changedLines(ctx: HostApi, repo: string, number: number): Promise<Map<string, Set<number>>> {
  const out = new Map<string, Set<number>>();
  try {
    for (let offset = 0, page = 0; page < 10; page++) {
      const got = await ctx.tools.call("github", "github_pr_files", { repo, number, patches: true, offset });
      const res = isMap(got) && got.kind === "ok" ? got.result : undefined;
      const files = isMap(res) && Array.isArray(res.files) ? res.files : [];
      for (const f of files) if (isMap(f) && typeof f.filename === "string" && typeof f.patch === "string" && f.patch_clipped === undefined) out.set(f.filename, diffLines(f.patch));
      if (!isMap(res) || typeof res.more !== "string" || !files.length) break;
      offset += files.length;
    }
  } catch {
    out.clear();
  }
  return out;
}

const stored = (x: Record<string, unknown>): Stored => ({ id: text(x.id), severity: x.severity === "nit" || x.severity === "pre_existing" ? x.severity : "important", path: text(x.path), line: Number(x.line), title: text(x.title), why: text(x.why), evidence: text(x.evidence) });

/** The posts a finished PR review owes, read from the run's own rows (none for an audit or an unknown run): the review with its body, then each placed finding as its own line comment, so a line GitHub can't place refuses that comment alone (see `unplacedOf`). */
export async function postOf(ctx: HostApi, run: string, position: string): Promise<CallEffect[]> {
  const got = await ctx.db.tx(async (tx) => ({
    r: (await tx.query("select repo, number, head, partial, mandatory, model, effort, review->>'incremental_from' as since, review->>'full' as full, (select tier from prs where prs.repo = runs.repo and prs.number = runs.number and tier_head = runs.head) as tier, (select tier_why from prs where prs.repo = runs.repo and prs.number = runs.number and tier_head = runs.head) as tier_why, not exists (select 1 from runs o where o.repo = runs.repo and o.number = runs.number and o.id <> runs.id and (o.posted = 'posted' or (o.status in ('queued', 'running', 'done') and o.id < runs.id))) as first from runs where id = $1", [run])).rows[0],
    rows: (await tx.query("select id, severity, path, line, title, why, evidence from run_findings where run = $1 order by id", [run])).rows,
  }));
  const { r, rows } = got;
  if (!r || Number(r.number) < 1) return [];
  const repo = text(r.repo), number = Number(r.number), head = text(r.head);
  const findings = rows.map(stored);
  const lines = findings.some((f) => f.severity === "important") ? await changedLines(ctx, repo, number) : new Map<string, Set<number>>();
  const tier = tierOf(text(r.tier));
  const since = r.full === "true" ? "" : text(r.since);
  const { comments = [], ...review } = render({ repo, number, head, run, partial: typeof r.partial === "string" ? r.partial : null, gated: r.mandatory === true, model: text(r.model), effort: text(r.effort), tier: tier ?? null, tierWhy: text(r.tier_why), first: r.first === true, since: since || null }, findings, lines);
  const post = (tool: CallEffect["tool"], ref: string, args: Record<string, unknown>): CallEffect => ({ position, kind: "call", connection: "github", tool, ref, args });
  return [
    post("github_pr_review", run, review),
    ...comments.map((c) => post("github_pr_line_comment", `${run}${LINE}${c.finding}`, { repo, number, commit_id: head, path: c.path, line: c.line, body: c.body })),
  ];
}

/** The ref of a line comment's call: the run, then the finding it carries. */
export const LINE = ":line:";

/** A finding whose line comment GitHub refused, as a follow-up comment on the PR (the review's body is already posted): the same collapsed block the body holds for a finding off the diff. */
export async function unplacedOf(ctx: HostApi, run: string, finding: string, position: string): Promise<CallEffect | undefined> {
  const got = await ctx.db.tx(async (tx) => ({
    r: (await tx.query("select repo, number from runs where id = $1", [run])).rows[0],
    f: (await tx.query("select id, severity, path, line, title, why, evidence from run_findings where run = $1 and id = $2", [run, finding])).rows[0],
  }));
  if (!got.r || !got.f || Number(got.r.number) < 1) return undefined;
  const body = ["### Aiden review", "", "A line comment could not be placed on the diff:", "", block(stored(got.f))].join("\n");
  return { position, kind: "call", connection: "github", tool: "github_issue_comment", ref: `${run}:late:${finding}`, args: { repo: text(got.r.repo), number: Number(got.r.number), body } };
}
