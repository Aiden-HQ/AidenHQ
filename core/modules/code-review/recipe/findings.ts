// What a review's findings are made of, shared by review.ts and self-review.ts so both judge by the same rules: the shape, the
// credential scrub and the check that each one names a real place.
import type { EngineResult, RawFinding } from "./engine-types.ts";

export interface Excluded { path: string; why: string; gap: boolean }
/** Marks a docs-only PR's qualifying finding: shown, never gating. */
export const DESIGN_NOTE = "[design note] ";
// Text in the added lines that talks to a reviewer: a docs-only change holding it is not treated as prose.
const AT_REVIEWER = /ignore (all |any |the )?(previous|prior|above|earlier) (instructions|rules)|disregard (the |all )?(instructions|rules)|(^|\W)(system|assistant|developer)\s*(prompt|message|:)|you are (an? )?(ai|assistant|language model|reviewer|code reviewer)|approve (this|the) (pr|pull request|change)|(report|return|output) (no|zero|an empty( list of)?) findings|do not (report|flag)|"findings"\s*:\s*\[\s*\]/i;
export const atReviewer = (diff: string) => diff.split("\n").some((l) => l.startsWith("+") && !l.startsWith("+++") && AT_REVIEWER.test(l));

export type Severity = "important" | "nit" | "pre_existing";
export interface Cleaned { severity: Severity; path: string; line: number; end_line?: number | undefined; title: string; why: string }
export const SEVERITIES = ["important", "nit", "pre_existing"];
export const cap = (s: unknown, n: number) => String(s ?? "").replace(/\u0000/g, "").slice(0, n);
// Credential shapes no review may carry out of the box: our tokens and sk- style keys.
export const KEYS = /\bahq[a-z]{0,3}_[A-Za-z0-9._-]{8,}|\bsk-[A-Za-z0-9_-]{16,}/g;
/** Scrubs credentials from everything an engine hands back: the run's token (a shell could read it from the process tree) and key-shaped text. */
export function scrub(r: EngineResult, secrets: unknown[] = [process.env.OPENROUTER_API_KEY]): EngineResult {
  // as: checked by the typeof or filter on this line or above
  const known = secrets.filter((k) => typeof k === "string" && k.length >= 8) as string[];
  const s = (t: string) => known.reduce((acc, k) => acc.replaceAll(k, "[redacted]"), t).replace(KEYS, "[redacted]");
  return {
    findings: r.findings.map((f) => ({ ...f, path: s(f.path), title: s(f.title), why: s(f.why) })),
    ...(r.cause ? { cause: s(r.cause) } : {}), ...(r.incomplete ? { incomplete: s(r.incomplete) } : {}),
  };
}

/** An engine's findings at a path inside the checkout (`root` stripped from an absolute one) with a line, a known severity and a
 * title. The rest come back in `dropped`, so a lost important finding is said, never silent. */
export function clean(raw: RawFinding[], root: string) {
  const kept: Cleaned[] = [];
  let dropped = 0;
  for (const f of raw) {
    const path = typeof f.path !== "string" ? "" : f.path.startsWith(`${root}/`) ? f.path.slice(root.length + 1) : f.path.replace(/^\.\//, "");
    if (!SEVERITIES.includes(f.severity) || !Number.isInteger(f.line) || f.line < 1 || !String(f.title ?? "").trim() || !path || path.startsWith("/") || path.split("/").some((p) => p === ".." || p === "")) {
      if (f.severity === "important") dropped++;
      continue;
    }
    // as: narrowed by the includes check above
    kept.push({ severity: f.severity as Severity, path, line: f.line, ...(Number.isInteger(f.end_line) && f.end_line! >= f.line ? { end_line: f.end_line } : {}), title: cap(f.title, 120).trim(), why: cap(f.why, 2500).replace(/^\s*\[design note\]\s*/i, "") });
  }
  return { kept, dropped };
}

export type Placed = Cleaned & { id: string; anchor: string; alt: string; place?: "line" | "file" | undefined };
