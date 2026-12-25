// The merge rubric: whether a PR may merge at a head, judged against the head's tier. A pure function of the facts the
// module's rows give it, so Task 5's merge rule and the `aidenhq/review` status read one answer: pass once the mandatory reviewers are done and no important finding of a mandatory run is open;
// else wait, naming each reason and how it unblocks. There is no fail: the merge rule asks again.
import type { Tier } from "../recipe/tiers.ts";
import { whereOf } from "../recipe/findings.ts";
import { gated, label, type TierCfg } from "./config.ts";
import { need, POST_CONFIRM_MS, postRetryMs, retryAfterMs, reviewedHead, type Run } from "./coverage.ts";
export type { Run } from "./coverage.ts";

export type Reason = { code: string; text: string; unblock?: string };
export type OpenFinding = { id: string; title: string; path: string; line: number };
export type Facts = {
  /** Whether the repo is in the watch list; an unwatched repo has no review coming, so the gate passes it. */
  watched: boolean;
  /** The watch setting's errors: while it has any, an unwatched repo may be one whose entry was dropped, so the gate waits. */
  configErrors?: string[] | undefined;
  /** The head module state has for the PR: undefined when the PR was never seen. */
  seen?: string | undefined;
  head: string;
  /** The head's tier and its config; undefined while it is unclassified. */
  tier?: { name: Tier; cfg: TierCfg } | undefined;
  /** Why the module doesn't review this head by itself (a draft, a manual fork); undefined: it does. */
  waits?: "draft" | "fork" | undefined;
  /** Every mandatory run of the PR, any head (one-offs left out). */
  runs: Run[];
  /** Important findings still open that a mandatory, posted run found. */
  open: OpenFinding[];
};
/** A failed mandatory run's whole cause: the status description is capped at 140 characters, so it is said on the PR instead. */
export type FailureCause = { run: string; label: string; head: string; why: string };
export type Verdict = { verdict: "pass" | "wait"; reasons: Reason[]; requires_review: boolean; tier?: Tier; open_important: number; partial?: true; standing?: { rounds: number; of: number }; reviewed_head?: string; causes?: FailureCause[] };

/** A run its model call was refused by the install's spend limit (the gateway's words). */
const SPEND_LIMIT = /spend limit (?:was )?reached|spend cap reached|cap_reached/i;

const short = (sha: string) => sha.slice(0, 7);
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

/** The head's verdict, from its need (coverage.ts): pass once every owed review covers it, no sent post is still out, and no important finding is open. */
export function verdict(f: Facts, now = Date.now()): Verdict {
  const causes: FailureCause[] = [];
  const wait = (reasons: Reason[], requires_review = true): Verdict => ({ verdict: "wait", reasons, requires_review, ...(f.tier ? { tier: f.tier.name } : {}), open_important: f.open.length, ...(causes.length ? { causes } : {}) });
  if (!f.watched) {
    if (!f.configErrors?.length) return { verdict: "pass", reasons: [], requires_review: false, open_important: 0 };
    return wait([{ code: "config", text: `settings.code_review has errors, so this repo may be a watched one whose entry was dropped: ${f.configErrors.join("; ").slice(0, 300)}`, unblock: "fix settings.code_review" }], false);
  }
  // Until the head is seen and classified nothing is known of it: these answers carry no tier.
  const bare = (r: Reason[]): Verdict => ({ verdict: "wait", reasons: r, requires_review: true, open_important: f.open.length });
  if (f.seen === undefined) return bare([{ code: "not_started", text: "code review hasn't seen this pull request yet", unblock: "it starts by itself within a minute or two" }]);
  if (f.seen !== f.head) return bare([{ code: "moved", text: `code review sees the pull request at ${short(f.seen)}, not ${short(f.head)}: the newer head is being reviewed`, unblock: "it resumes by itself once the head is reviewed" }]);
  if (!f.tier) return bare([{ code: "not_started", text: `classifying: the risk tier of ${short(f.head)} isn't read yet`, unblock: "it resumes by itself within a minute or two" }]);
  const { cfg } = f.tier;
  // Every pass of a seen head says what was last reviewed: passing is not the same as a review having seen this head.
  const last = reviewedHead(f.runs, f.head);
  const reviewed = last === undefined ? {} : { reviewed_head: last };
  const reasons: Reason[] = [];
  const findings = () => reasons.push({
    code: "findings",
    text: `${f.open.length} important finding${f.open.length === 1 ? "" : "s"} open: ${f.open.slice(0, 10).map((o) => `${o.title.slice(0, 80)} (${whereOf(o)}, id ${o.id})`).join("; ")}${f.open.length > 10 ? "; …" : ""}`,
    unblock: "record each outcome with code_review_resolve ({ repo, number, id, word: fixed (once the fix is pushed), disputed, by design or won't fix, reason }), or reply `fixed: <what changed>` on its thread; the owner may also dismiss it",
  });
  // A tier no mandatory combo gates asks for no review, only what earlier mandatory runs left open.
  if (!gated(cfg)) {
    if (f.open.length) findings();
    return reasons.length ? wait(reasons, false) : { verdict: "pass", reasons: [], requires_review: false, tier: f.tier.name, open_important: 0, ...reviewed };
  }
  const n = need(cfg, f.runs, f.head, f.waits === undefined);
  const caused = (r: Run) => causes.push({ run: r.id, label: label(r), head: r.head, why: r.why ?? "" });
  for (const s of n.slots) {
    const r = s.run;
    const who = `${s.moment === "open" ? "opening" : "push"} review by ${s.combo.engine} · ${s.combo.model}`;
    if (s.state === "waiting") {
      reasons.push(f.waits === "fork"
        ? { code: "fork", text: `a fork's pull request: the ${who} runs when a member asks`, unblock: "a member with write access comments `aiden review` on the pull request" }
        : { code: "draft", text: "a draft: code review starts when it's marked ready", unblock: "mark the pull request ready for review" });
    } else if (s.state === "missing") reasons.push({ code: "not_started", text: `the ${who} of ${short(f.head)} is queued`, unblock: "it starts by itself within a minute or two" });
    else if (s.state === "running" && r) {
      if (SPEND_LIMIT.test(r.why ?? "")) reasons.push({ code: "spend_limit", text: `install spend limit reached: the ${who} of ${short(r.head)} can't run`, unblock: "raise the spend limit in Settings, or wait for it to reset" });
      else reasons.push({ code: "running", text: `the ${who} of ${short(r.head)} is ${r.status}`, unblock: "it resumes by itself when the review finishes" });
    } else if (s.state === "posting" && r) reasons.push({ code: "posting", text: `the ${who} of ${short(r.head)} finished and is being posted to GitHub`, unblock: "it resumes by itself once the post lands" });
    else if (s.state === "post_refused" && r) {
      const after = (r.sent ?? r.ended ?? now) + postRetryMs(r.tries ?? 1) - now;
      reasons.push({ code: "not_posted", text: `GitHub refused the post of the ${who} of ${short(r.head)} (${(r.why ?? "refused").slice(0, 160)})`, unblock: after > 0 ? `it is posted again by itself in about ${minutes(after)} min` : "it is posted again by itself now" });
    } else if (s.state === "failed" && r) {
      const after = (r.ended ?? now) + retryAfterMs(s.failures) - now;
      reasons.push({ code: "failed", text: `the ${who} of ${short(r.head)} failed (${(r.why ?? "").slice(0, 160)})`, unblock: `${after > 0 ? `it runs again by itself in about ${minutes(after)} min` : "it runs again by itself now"}; \`aiden review\` on the pull request runs it now` });
      caused(r);
    }
  }
  for (const r of n.holds) reasons.push({ code: "posting", text: `the review of the earlier head ${short(r.head)} was sent to GitHub and may still land`, unblock: `it resumes by itself once GitHub's answer is known (at most about ${minutes(POST_CONFIRM_MS)} min)` });
  if (f.open.length) findings();
  if (reasons.length) return wait(reasons);
  const partial = n.slots.some((s) => s.run?.partial);
  const standing = n.moment === null && cfg.push_rounds !== null && cfg.on_push.some((c) => c.mandatory) ? { rounds: n.rounds, of: cfg.push_rounds } : undefined;
  return { verdict: "pass", reasons: [], requires_review: true, tier: f.tier.name, open_important: 0, ...(partial ? { partial: true as const } : {}), ...(standing ? { standing } : {}), ...reviewed };
}

/** The reasons that fail the head's status: each needs an action before it can merge. The others wait (pending). */
const FAILING = new Set(["failed", "not_posted", "spend_limit"]);
export type Status = { state: "pending" | "success" | "failure"; description: string };

/**
 * The head's `aidenhq/review` commit status, from its verdict: success once it passes, failure with what is open or what cannot
 * run, pending while a review is still to come. Undefined while nothing is known (unwatched, not seen, tier unread): nothing is
 * written for a head that is not final.
 */
export function statusOf(v: Verdict): Status | undefined {
  if (v.verdict === "pass") {
    const said = !v.requires_review ? "code review not required for this change" : v.partial ? "code review passed, with partial coverage" : "code review passed";
    return { state: "success", description: v.standing ? `${said}: push reviews used (${v.standing.rounds} of ${v.standing.of}), earlier reviews stand` : said };
  }
  const codes = v.reasons.map((r) => r.code);
  if (codes.some((c) => c === "config" || c === "moved") || (!v.tier && codes.includes("not_started"))) return undefined;
  if (codes.includes("findings")) return { state: "failure", description: `${v.open_important} important finding${v.open_important === 1 ? "" : "s"} open` };
  const failing = v.reasons.find((r) => FAILING.has(r.code));
  if (failing) return { state: "failure", description: failing.text.slice(0, 140) };
  // The first reason says what the head waits on: a draft, a fork, a queued, running or posting review.
  return { state: "pending", description: (v.reasons[0]?.text ?? "code review is running").slice(0, 140) };
}
