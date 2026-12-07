// The decision core of approval carry-forward: who approved, whether each approval still covers the PR's head, and what the
// `aidenhq/approval-holds` check says. Pure: the shell (evaluate.ts) reads GitHub and the judge's result and passes them in.

export type Rating = "trivial" | "same_intent" | "different";
export type Review = { id: number; reviewer: string; state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED"; commit: string; at: string; writer: boolean };
/** An approval as first seen: its commit, and the base branch at the review's own time (never read at first poll). */
export type Baseline = { reviewId: number; reviewer: string; commit: string; baseRef: string };
export type Mode = "observe" | "enforce";
export type BoxResult =
  | { kind: "clean" } | { kind: "protected"; paths: string[] }
  | { kind: "rated"; rating: Rating; reason: string; change?: string | undefined; model: string }
  | { kind: "error"; why: string } | { kind: "running" };
export type Pre = "covered_head" | "retargeted" | "force_pushed" | "needs_box";
export type Cover = { reviewId: number; reviewer: string; commit: string; covered: boolean; why: Pre | "clean" | "protected" | Rating | "error" | "running"; detail?: string };
export type Verdict = {
  conclusion: "success" | "failure" | "neutral" | null;
  reason: "ok" | "missing_approval" | "changes_requested" | "outage" | "substantive" | "pending";
  title: string;
  summary: string;
  /** The approvals the check has decided it cannot carry (a judge outage or a run still going decides nothing, so those are left out). */
  uncovered: number[];
};

const OPINIONATED = new Set<Review["state"]>(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

/**
 * Each writer's latest opinionated review decides: a later COMMENTED never erases an approval, a later CHANGES_REQUESTED replaces it.
 * Enforce counts only what GitHub still counts (a DISMISSED review is no approval). Observe keeps the baseline the module recorded
 * when it saw the approval, so tuning still works after GitHub dismisses a stale approval.
 * An approval with no recorded baseline gets an empty `baseRef`, which `pre` reads as a retarget: never covered, never a pass.
 */
export function opinions(reviews: Review[], mode: Mode, baseline: Baseline[]): { approvals: Baseline[]; blocking: Review[] } {
  const latest = new Map<string, Review>();
  const order = [...reviews].filter((r) => r.writer && OPINIONATED.has(r.state)).sort((a, b) => (a.at === b.at ? a.id - b.id : a.at < b.at ? -1 : 1));
  for (const r of order) latest.set(r.reviewer, r);
  const approvals: Baseline[] = [];
  const blocking: Review[] = [];
  for (const r of latest.values()) {
    if (r.state === "CHANGES_REQUESTED") blocking.push(r);
    else if (r.state === "APPROVED") approvals.push(baseline.find((b) => b.reviewId === r.id) ?? { reviewId: r.id, reviewer: r.reviewer, commit: r.commit, baseRef: "" });
    else if (mode === "observe") {
      const kept = baseline.find((b) => b.reviewId === r.id);
      if (kept) approvals.push(kept);
    }
  }
  return { approvals, blocking };
}

/** The cheap checks, in order: a retarget first (a head equal to the approved commit means nothing on another base), then the head, then history. */
export function pre(a: Baseline, pr: { head: string; baseRef: string }, ancestor: boolean): Pre {
  if (pr.baseRef !== a.baseRef) return "retargeted";
  if (pr.head === a.commit) return "covered_head";
  if (!ancestor) return "force_pushed";
  return "needs_box";
}

const cover = (a: Baseline, covered: boolean, why: Cover["why"], detail?: string): Cover => ({ reviewId: a.reviewId, reviewer: a.reviewer, commit: a.commit, covered, why, ...(detail === undefined ? {} : { detail }) });

/** The cover for a cheap check that decided (`needs_box` is the box's to decide). */
export function fromPre(a: Baseline, p: Exclude<Pre, "needs_box">): Cover {
  if (p === "covered_head") return cover(a, true, p);
  return cover(a, false, p, p === "retargeted" ? "the pull request was retargeted since the approval" : "the branch was force-pushed and no longer holds the approved commit");
}

export function fromBox(a: Baseline, r: BoxResult): Cover {
  switch (r.kind) {
    case "clean": return cover(a, true, "clean");
    case "protected": return cover(a, false, "protected", `it changes protected paths (${r.paths.join(", ")})`);
    case "rated": return cover(a, r.rating !== "different", r.rating, r.change ?? r.reason);
    case "error": return cover(a, false, "error", r.why);
    case "running": return cover(a, false, "running");
  }
}

const DEFINITE = new Set<Cover["why"]>(["retargeted", "force_pushed", "protected", "different"]);

function enforce(covers: Cover[], blocking: Review[]): Verdict {
  const uncovered = covers.filter((c) => !c.covered && c.why !== "running" && c.why !== "error").map((c) => c.reviewId);
  const base = { uncovered };
  if (blocking.length) return { ...base, conclusion: "failure", reason: "changes_requested", title: `${blocking.map((r) => r.reviewer).join(", ")} requested changes`, summary: "A reviewer's latest review asks for changes; the approval check passes only once they are resolved." };
  if (!covers.length) return { ...base, conclusion: "failure", reason: "missing_approval", title: "needs a person's approval", summary: "No person with write access has approved this pull request. The checker never approves first." };
  const bad = covers.find((c) => !c.covered && DEFINITE.has(c.why));
  if (bad) return { ...base, conclusion: "failure", reason: "substantive", title: `a change since ${bad.reviewer}'s approval needs a person: ${bad.detail ?? bad.why}`, summary: `A change since ${bad.reviewer}'s approval (${bad.commit.slice(0, 12)}) is not one the approval covers: ${bad.detail ?? bad.why}. A person needs to look at it.` };
  const out = covers.find((c) => c.why === "error");
  if (out) return { ...base, conclusion: "failure", reason: "outage", title: "the approval checker could not rate the change; it will be rated again", summary: `The checker could not rate the change since ${out.reviewer}'s approval (${out.detail ?? "no reason given"}). It is rated again automatically; nothing was dismissed.` };
  if (covers.some((c) => c.why === "running")) return { ...base, conclusion: null, reason: "pending", title: "the approval checker is rating the change", summary: "The change since an approval is being rated." };
  return { ...base, conclusion: "success", reason: "ok", title: "every approval covers the current head", summary: covers.map((c) => `${c.reviewer}'s approval (${c.commit.slice(0, 12)}): ${c.why}`).join("\n") };
}

/** Observe never concludes anything but neutral (GitHub counts neutral as passing): the title says what enforce would have decided. */
function observe(v: Verdict): Verdict {
  if (v.conclusion === null) return v;
  return { ...v, conclusion: "neutral", title: `observe: ${v.title}`, summary: `Observe mode: nothing is required or changed. Enforce would have said: ${v.conclusion}.\n${v.summary}` };
}

export function verdict(mode: Mode, covers: Cover[], blocking: Review[]): Verdict {
  const v = enforce(covers, blocking);
  return mode === "observe" ? observe(v) : v;
}

/** A merge-queue commit passes only when every member PR holds a current pass at its queued head. */
export function groupVerdict(mode: Mode, members: { number: number; head: string; pass: boolean; pending?: boolean }[]): Verdict {
  const failing = members.filter((m) => !m.pass);
  const v: Verdict = !members.length
    ? { conclusion: "failure", reason: "missing_approval", title: "the merge group has no pull requests", summary: "The queue's commit names no pull request, so nothing is approved.", uncovered: [] }
    : failing.length && failing.every((m) => m.pending)
      ? { conclusion: null, reason: "pending", title: "a queued pull request is still being rated", summary: `${failing.map((m) => `#${m.number}`).join(", ")} is being rated at its queued head.`, uncovered: [] }
    : failing.length
      ? { conclusion: "failure", reason: "substantive", title: `pull request ${failing.map((m) => `#${m.number}`).join(", ")} does not hold a current pass`, summary: `Each queued pull request needs a current pass at its queued head; ${failing.map((m) => `#${m.number} (${m.head.slice(0, 12)})`).join(", ")} has none.`, uncovered: [] }
      : { conclusion: "success", reason: "ok", title: "every queued pull request holds a current pass", summary: members.map((m) => `#${m.number} at ${m.head.slice(0, 12)}`).join("\n"), uncovered: [] };
  return mode === "observe" ? observe(v) : v;
}

/** What a verdict is bound to: the PR, head, target branch, the base the head contains, the module's settings and the reviews it read. Canonical JSON; the shell hashes it. */
export function bindingKey(b: { repo: string; number: number; head: string; baseRef: string; baseMerged: string; settingsRev: number; reviews: { id: number; state: string }[] }): string {
  const reviews = [...b.reviews].sort((x, y) => x.id - y.id).map((r) => [r.id, r.state]);
  return JSON.stringify([b.repo, b.number, b.head, b.baseRef, b.baseMerged, b.settingsRev, reviews]);
}
