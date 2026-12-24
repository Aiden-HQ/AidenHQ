// What a review's findings are made of, shared by review.ts and self-review.ts so both judge by the same rules: the shape, the
// credential scrub, and keeping important findings as no-line findings when their place cannot be trusted.
import type { EngineResult, RawFinding } from "./engine-types.ts";

export interface Excluded { path: string; why: string; gap: boolean }
/** Marks a docs-only PR's qualifying finding: shown, never gating. */
export const DESIGN_NOTE = "[design note] ";
// Text in the added lines that talks to a reviewer: a docs-only change holding it is not treated as prose.
const AT_REVIEWER = /ignore (all |any |the )?(previous|prior|above|earlier) (instructions|rules)|disregard (the |all )?(instructions|rules)|(^|\W)(system|assistant|developer)\s*(prompt|message|:)|you are (an? )?(ai|assistant|language model|reviewer|code reviewer)|approve (this|the) (pr|pull request|change)|(report|return|output) (no|zero|an empty( list of)?) findings|do not (report|flag)|"findings"\s*:\s*\[\s*\]/i;
export const atReviewer = (diff: string) => diff.split("\n").some((l) => l.startsWith("+") && !l.startsWith("+++") && AT_REVIEWER.test(l));

export type Severity = "important" | "nit" | "pre_existing";
export interface Cleaned { severity: Severity; path: string; line: number; end_line?: number | undefined; title: string; why: string; evidence?: string | undefined }
export const SEVERITIES = ["important", "nit", "pre_existing"];
export const cap = (s: unknown, n: number) => String(s ?? "").replace(/\u0000/g, "").slice(0, n);
/** A finding has a usable place only with a safe relative path and a positive integer line; `path: ""` and `line: 0` are the explicit no-line marker. */
export const hasLocation = (f: { path: string; line: number }) => typeof f.path === "string" && f.path !== "" && Number.isInteger(f.line) && f.line >= 1;
/** The normalized finding text used for a no-location finding's stable ids and anchors. */
export const normText = (t: string) => t.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
/** Like `normText`, but keeps operators that distinguish one code failure from another (`x < 0` vs `x > 0`). */
export const identityText = (t: string) => t.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}<>!=+\-*/%&|^~]+/gu, " ").replace(/\s*([<>!=+\-*/%&|^~]+)\s*/g, "$1").replace(/\s+/g, " ").trim();
/** A finding's place as a reader sees it: `path:line`, path-only context with its explicit missing line, or just `no line`. */
export const whereOf = (f: { path: string; line: number }, short = false) => {
  const path = short ? (f.path.split("/").pop() ?? f.path) : f.path;
  if (!hasLocation(f)) return path ? `${path} (no line)` : "no line";
  return `${path}:${f.line}`;
};
// Credential shapes no review may carry out of the box: our tokens and sk- style keys.
export const KEYS = /\bahq[a-z]{0,3}_[A-Za-z0-9._-]{8,}|\bsk-[A-Za-z0-9_-]{16,}/g;
/** Scrubs credentials from everything an engine hands back: the run's token (a shell could read it from the process tree) and key-shaped text. */
export function scrub(r: EngineResult, secrets: unknown[] = [process.env.OPENROUTER_API_KEY]): EngineResult {
  // as: checked by the typeof or filter on this line or above
  const known = secrets.filter((k) => typeof k === "string" && k.length >= 8) as string[];
  const s = (t: string) => known.reduce((acc, k) => acc.replaceAll(k, "[redacted]"), t).replace(KEYS, "[redacted]");
  return {
    findings: r.findings.map((f) => ({ ...f, path: s(f.path), title: s(f.title), why: s(f.why), ...(typeof f.evidence === "string" ? { evidence: s(f.evidence) } : {}) })),
    ...(r.cause ? { cause: s(r.cause) } : {}), ...(r.incomplete ? { incomplete: s(r.incomplete) } : {}),
  };
}

/** An engine's findings with a known severity and title: a safe relative path and a real line when it has them, else an explicit
 * no-line finding (`line: 0`, path-only context when the path is safe). Important findings without a usable place are kept, never
 * counted as dropped; malformed important ones (no title) still come back in `dropped`. Nits and pre-existing findings without a
 * usable place are dropped. */
export function clean(raw: RawFinding[], root: string) {
  const kept: Cleaned[] = [];
  let dropped = 0;
  for (const f of raw) {
    const rawPath = typeof f.path !== "string" ? "" : f.path.startsWith(`${root}/`) ? f.path.slice(root.length + 1) : f.path.replace(/^\.\//, "");
    const path = rawPath !== "" && !rawPath.startsWith("/") && !rawPath.split("/").some((p) => p === ".." || p === "") ? rawPath : "";
    const line = hasLocation({ path, line: f.line }) ? f.line : 0;
    if (!SEVERITIES.includes(f.severity) || !String(f.title ?? "").trim()) {
      if (f.severity === "important") dropped++;
      continue;
    }
    if (!hasLocation({ path, line }) && f.severity !== "important") continue;
    const evidence = typeof f.evidence === "string" && f.evidence.trim() ? cap(f.evidence, 2500) : undefined;
    // as: narrowed by the includes check above
    kept.push({ severity: f.severity as Severity, path, line, ...(line > 0 && Number.isInteger(f.end_line) && f.end_line! >= line ? { end_line: f.end_line } : {}), title: cap(f.title, 120).trim(), why: cap(f.why, 2500).replace(/^\s*\[design note\]\s*/i, ""), ...(evidence !== undefined ? { evidence } : {}) });
  }
  return { kept, dropped };
}

export type Placed = Cleaned & { id: string; anchor: string; alt: string; place?: "line" | "file" | undefined };
