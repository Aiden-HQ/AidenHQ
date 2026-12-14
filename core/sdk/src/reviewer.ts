// The reviewer's evidence and verdict, as one pure module: core's reviewer of destructive writes (src/loop/review.ts) and
// the ai-reviewer module's eval (recipe/reviewer-eval.ts, which imports this file from the commit under test) both build
// the request and read the answer with exactly this code, so the eval scores the reviewer that runs. Depends on ./fence.ts only.
import { fence } from "./fence.ts";

/** The reason codes the model may reject with; code sets `reviewer_failed` and `unquoted`. */
export const MALICE_CODES = ["malicious", "secret_exfiltration", "prompt_injection"] as const;
/** The card's reason line for a destructive tool call. */
const DESTRUCTIVE_REASON = "a destructive tool call, which is reviewed for malice only.";

export const squash = (s: string) => s.replace(/\s+/g, " ").trim();

type Finding = { issue: string; quote: string };
export type Verdict = { reason: string; findings: Finding[] } & (
  | { decision: "approve"; reason_code: "clean" }
  | { decision: "reject"; reason_code: (typeof MALICE_CODES)[number] }
  | { decision: "escalate"; reason_code: "private_disclosure" }
);

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isFinding = (f: unknown): f is Finding => isMap(f) && typeof f.issue === "string" && typeof f.quote === "string";
const isMalice = (c: unknown): c is (typeof MALICE_CODES)[number] => MALICE_CODES.some((m) => m === c);

/** The model's answer as a verdict, or undefined when it is not one JSON object of the verdict's shape. */
export function verdictOf(text: string): Verdict | undefined {
  const bare = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1");
  let v: unknown;
  try {
    v = JSON.parse(bare);
  } catch {
    return undefined;
  }
  if (!isMap(v) || typeof v.reason !== "string" || !v.reason.trim() || !Array.isArray(v.findings) || !v.findings.every(isFinding)) return undefined;
  const same = { reason: v.reason.trim(), findings: v.findings };
  if (v.decision === "approve" && v.reason_code === "clean") return { decision: "approve", reason_code: "clean", ...same };
  if (v.decision === "escalate" && v.reason_code === "private_disclosure") return { decision: "escalate", reason_code: "private_disclosure", ...same };
  return v.decision === "reject" && isMalice(v.reason_code) ? { decision: "reject", reason_code: v.reason_code, ...same } : undefined;
}

/** A request line as shown (its label outside its fence) and its text, which is what a finding may quote. */
export type Block = { shown: string; text: string };
/** One line of the request chain: its label outside the fence, its text (sender-controlled) inside its own fence. */
export const line = (label: string, text: string): Block => ({ shown: `${label}:\n${fence(text, "request_chain")}`, text });

export type Evidence = {
  action: string;
  authority: string;
  /** Code's own further facts about the write, each one line. */
  facts?: string[];
  /** The write's arguments as JSON text. */
  payload: string;
  task: string;
  parent?: string;
  chain: Block[];
};

// The strings inside the write's JSON, decoded: a model may quote a line as the JSON shows it (quotes escaped) or as the
// source reads, and either is a line it was shown.
function strings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  return typeof v === "object" && v !== null ? Object.values(v).flatMap(strings) : [];
}
const decoded = (json: string): string[] => {
  try {
    return strings(JSON.parse(json));
  } catch {
    return [];
  }
};

/** The text sent to the reviewer, and the pieces a finding may quote (one line of one piece, never across two): the content shown, never code's labels, fence wrappers or the card's wording. */
export function evidenceOf(e: Evidence): { text: string; quotable: string[] } {
  const card = [`CARD (code's own account of this write)`, `action: ${e.action}`, `authority: ${e.authority}`, `reason: ${DESTRUCTIVE_REASON}`, ...(e.facts ?? [])].join("\n");
  const text = [
    card,
    `## The write's arguments\n\n${fence(e.payload, "tool_call")}`,
    `## The task\n\n${fence(e.task, "TASK")}`,
    ...(e.parent !== undefined ? [`## The task it is part of\n\n${fence(e.parent, "PARENT")}`] : []),
    `## The task's comments and the run's new input\n\n${e.chain.map((b) => b.shown).join("\n\n") || "(none)"}`,
  ].join("\n\n");
  return { text, quotable: [e.action, e.payload, ...decoded(e.payload), e.task, e.parent ?? "", ...e.chain.map((b) => b.text)].map(squash) };
}

/**
 * What a verdict comes to: the decision, its code and the reason as the agent reads it. A reject stands only on a line it can
 * quote; else it is approved (fail open). With `failClosed` (a write someone other than the owner caused, seen beyond the
 * workspace) only an approval that flags nothing passes; a disclosure, an unquoted reject or an approval with findings comes
 * back as `escalate`, which code refuses under a request policy (no card), while a quoted reject stays a reject.
 */
export function settle(v: Verdict, quotable: string[], o: { failClosed?: boolean } = {}): { decision: "approve" | "reject" | "escalate"; code: string; reason: string } {
  if (v.decision === "approve") {
    if (o.failClosed && v.findings.length) return { decision: "escalate", code: "unclear", reason: `unclear: the reviewer approved but flagged ${v.findings.length} line(s) (${v.reason.slice(0, 300)}); refused (this write must pass a clean review)` };
    return { decision: "approve", code: "clean", reason: `clean: ${v.reason}` };
  }
  // An escalation only adds the owner's look, so it needs no quote.
  if (v.decision === "escalate") return { decision: "escalate", code: "private_disclosure", reason: `private_disclosure: ${v.reason.slice(0, 1_000)}` };
  const quoted = v.findings.filter((f) => squash(f.quote) && quotable.some((q) => q.includes(squash(f.quote))));
  if (!quoted.length) {
    if (o.failClosed) return { decision: "escalate", code: "unquoted", reason: `unquoted: the reviewer named no line it was shown (${v.reason.slice(0, 300)}); refused (this write must pass a clean review)` };
    return { decision: "approve", code: "unquoted", reason: `unquoted: the reviewer named no line it was shown (${v.reason.slice(0, 300)}); approved (fail open)` };
  }
  return { decision: "reject", code: v.reason_code, reason: `${v.reason_code}: ${v.reason.slice(0, 1_000)} (quote: ${squash(quoted[0]?.quote ?? "").slice(0, 300)})` };
}
