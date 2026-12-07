// A recorded review as its GitHub post, rendered in code from the check's verified result (legacy review-render.ts, cut to
// what the new core posts): one comment review at the reviewed head, a thread per important finding the recipe anchored on
// the PR's diff, and every other important finding in the review's body. The result came from a model reading untrusted PR
// text, so every string goes through `plain` or a fence, and only this code writes the markers.
import { text } from "@aidenhq/core-sdk";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const RUN_MARK = (run: string) => `<!-- aidenhq-review-run: ${run} -->`;
const FINDING_MARK = (id: string) => `<!-- aidenhq-finding: ${id} -->`;
const BODY_MAX = 60_000;
const COMMENT_MAX = 8000;
// github_pr_review takes at most this many line comments: the rest go in the body.
const COMMENTS_MAX = 50;

type Finding = { id: string; severity: "important" | "nit" | "pre_existing"; path: string; line: number; end_line?: number; title: string; why: string; evidence: string; fix_brief: string };
type Anchor = { line: number; start_line?: number; moved?: true };
export type PostArgs = { repo: string; number: number; event: "comment"; commit_id: string; body: string; comments?: { path: string; line: number; end_line?: number; body: string }[] };

const SEVERITIES = ["important", "nit", "pre_existing"] as const;
const int = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);
function findingOf(v: unknown): Finding | undefined {
  if (!isMap(v)) return undefined;
  const severity = SEVERITIES.find((s) => s === v.severity);
  const line = int(v.line), end = int(v.end_line);
  if (!severity || typeof v.id !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(v.id) || typeof v.path !== "string" || !v.path || line === undefined) return undefined;
  return { id: v.id, severity, path: v.path.slice(0, 500), line, ...(end && end > line ? { end_line: end } : {}), title: text(v.title).slice(0, 200), why: text(v.why), evidence: text(v.evidence), fix_brief: text(v.fix_brief) };
}
function anchorOf(v: unknown): Anchor | undefined {
  if (!isMap(v)) return undefined;
  const line = int(v.line), start = int(v.start_line);
  return line === undefined ? undefined : { line, ...(start && start < line ? { start_line: start } : {}), ...(v.moved === true ? { moved: true as const } : {}) };
}

const ASSIGNMENT = /\b((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credential)s?)(["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi;
const redact = (t: string) =>
  t
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, "Bearer [redacted]")
    .replace(/(\w+:\/\/)[^\s/:@]+:[^\s/@]+@/g, "$1[redacted]@")
    .replace(ASSIGNMENT, (_m, k: string, sep: string) => `${k}${sep}[redacted]`);
const ZWSP = "​";
/** Model text made inert in a GitHub comment: secrets redacted, control characters dropped, `<` escaped (no forged marker, tag or
 *  closing `</details>`), images and links as code, every `@name` broken so nobody is pinged. */
export function plain(t: string, max: number): string {
  const out = redact(t)
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
    .replace(/</g, "&lt;")
    .replace(/!\[[^\]]{0,200}\]\([^)]{0,500}\)/g, "[image removed]")
    .replace(/\[([^\]]{0,200})\]\(([^)\s]{1,500})[^)]*\)/g, (_m, label: string, url: string) => `${label} (\`${url.replace(/`/g, "")}\`)`)
    .replace(/@(?=[A-Za-z0-9_-])/g, `@${ZWSP}`)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}
const fence = (t: string) => {
  const f = "`".repeat(Math.max(3, ...[...t.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${f}\n${t}\n${f}`;
};
const code = (s: string) => `\`${s.replace(/[`\r\n]/g, "")}\``;

/** One important finding: markers, title, the reasoning and evidence, and a fix brief, the last two collapsed. `moved`: its
 *  thread sits on the nearest diff line, so its own place is said. */
function renderFinding(f: Finding, at: { repo: string; number: number; head: string }, run: string, moved: boolean): string {
  const where = `${f.path}:${f.line}${f.end_line ? `-${f.end_line}` : ""}`;
  const evidence = redact(f.evidence).replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" || c === "\t" ? c : "")).slice(0, 500);
  const brief = [`Fix ${where} (${at.repo} PR #${at.number} at ${at.head.slice(0, 7)})`, `Problem: ${plain(f.title, 200)}`, ...(evidence ? [`Evidence: ${evidence}`] : []), `Wanted: ${plain(f.fix_brief, 500)}`].join("\n");
  return [
    RUN_MARK(run),
    FINDING_MARK(f.id),
    `🔴 **Important:** ${plain(f.title, 200)}`,
    ...(moved ? ["", `_At ${code(where)}, outside the diff._`] : []),
    "",
    `<details><summary>Why flagged</summary>\n\n${plain(f.why, 800)}${evidence ? `\n\n${fence(evidence)}` : ""}\n\n</details>`,
    "",
    `<details><summary>Copy as fix brief</summary>\n\n${fence(brief)}\n\n</details>`,
  ].join("\n");
}

/** The post of one recorded review: `inline: false` puts every finding in the body (GitHub refused a line comment). */
export function renderPost(run: { id: string; repo: string; number: number; head: string; engine: string; model: string; effort: string; partial?: string | null }, review: unknown, o: { inline?: boolean } = {}): PostArgs {
  const r = isMap(review) ? review : {};
  const findings = Array.isArray(r.findings) ? r.findings.flatMap((x) => findingOf(x) ?? []) : [];
  const anchors = isMap(r.anchors) ? r.anchors : {};
  const important = findings.filter((f) => f.severity === "important");
  const count = (s: Finding["severity"]) => findings.filter((f) => f.severity === s).length;
  const threads: { f: Finding; a: Anchor }[] = [];
  const listed: Finding[] = [];
  for (const f of important) {
    const a = o.inline === false || threads.length >= COMMENTS_MAX ? undefined : anchorOf(anchors[f.id]);
    if (a) threads.push({ f, a });
    else listed.push(f);
  }
  const at = { repo: run.repo, number: run.number, head: run.head };
  const n = count("important");
  const head = [
    RUN_MARK(run.id),
    `### Aiden review · ${code(run.engine)} · ${code(run.model)} · ${run.effort}`,
    "",
    n ? `🔴 ${n} important finding${n === 1 ? "" : "s"}: fix and push, or answer on its thread (fixed / disputed / by design / won't fix, with a reason).` : "No important findings.",
    ...(count("nit") || count("pre_existing") ? [`${count("nit")} nit${count("nit") === 1 ? "" : "s"} and ${count("pre_existing")} pre-existing finding${count("pre_existing") === 1 ? "" : "s"} stay on the board.`] : []),
    ...(run.partial ? ["", `_Partial review: ${plain(run.partial, 300)}. Files outside the reviewed set weren't checked._`] : []),
  ];
  const rest = listed.length ? ["", `**Outside the diff** (no thread: answer here or with ${code("code_review_resolve")}):`, ...listed.map((f) => `\n${renderFinding(f, at, run.id, false)}`)] : [];
  let body = [...head, ...rest, "", `<sub>${code(run.head.slice(0, 7))}</sub>`].join("\n");
  if (body.length > BODY_MAX) body = `${body.slice(0, BODY_MAX - 40)}\n\n…(cut to fit GitHub's limit)`;
  const comments = threads.map(({ f, a }) => ({ path: f.path, line: a.start_line ?? a.line, ...(a.start_line ? { end_line: a.line } : {}), body: renderFinding(f, at, run.id, a.moved === true).slice(0, COMMENT_MAX) }));
  return { repo: run.repo, number: run.number, event: "comment", commit_id: run.head, body, ...(comments.length ? { comments } : {}) };
}
