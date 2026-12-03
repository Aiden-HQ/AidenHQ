// Code review's API for a gated repo (code_review: a mandatory combo, compiled into GITHUB_REVIEW_GATED), with this module's own token: whether the repo is gated (undefined: not), the findings' words and key for ship's repair, and the pass a Tier 0 product merge and the merge queue's enqueue rest on. Readiness itself is the head's `aidenhq/review` status (merge-gate.ts decide), never this answer. Ungated repos never call it.

import { createHash } from "node:crypto";

/** undefined: not gated (may merge); pass; wait: why not yet (or unreachable); `findings`: only open important findings remain, none running or queued: the author's to fix. */
export type ReviewGate = (repo: string, number: number, head: string, live?: { base?: string; association?: string }) => Promise<undefined | { pass: true; /** the head's risk tier needs no review: it passed without one */ unreviewed?: true } | { wait: string; /** how each reason unblocks, for an agent or the merge card: ship never prints it */ unblock?: string; findings?: string; findingsKey?: string; /** some reason is an open finding (findings is set only when all are) */ hasFindings?: true }>;

export function createReviewGate(o: { gated: string[]; url: string; key: () => string; fetchFn?: typeof fetch }): ReviewGate {
  const gated = new Set(o.gated.map((r) => r.toLowerCase()));
  const fetchFn = o.fetchFn ?? fetch;
  // The same words for every failure, so a wait reported each pass reads (and keys) the same until code review answers.
  const unreachable = () => ({ wait: "code review can't be reached: the merge waits until it answers" });
  return async (repo, number, head, live = {}) => {
    if (!gated.has(repo.toLowerCase())) return undefined;
    let r: Response;
    try {
      // The caller's live read of the PR (base branch, author association), where it has one: code review answers pending when its
      // risk tier came from other ones.
      const q = new URLSearchParams({ repo: repo.toLowerCase(), pr: String(number), head, ...(live.base ? { base: live.base } : {}), ...(live.association ? { association: live.association } : {}) });
      r = await fetchFn(`${o.url.replace(/\/+$/, "")}/v1/verdict?${q}`, { headers: { authorization: `Bearer ${o.key()}` }, signal: AbortSignal.timeout(15_000) });
    } catch {
      return unreachable();
    }
    if (r.status >= 500) return unreachable();
    const v = (await r.json().catch(() => ({}))) as { verdict?: string; requires_review?: boolean; reasons?: { code?: string; text?: string; unblock?: string }[] };
    if (!r.ok) return { wait: `code review answered ${r.status}` };
    // A head whose risk tier needs no review passes too, but says so: no mandatory review covered it (productMergeEligible).
    if (v.verdict === "pass") return v.requires_review === false ? { pass: true, unreviewed: true } : { pass: true };
    const reasons = (v.reasons ?? []).map((x) => String(x.text ?? "").slice(0, 600));
    const unblock = (v.reasons ?? []).flatMap((x) => (x.unblock ? [String(x.unblock).slice(0, 300)] : [])).join("; ");
    const wait = `code review: ${reasons.join("; ") || "not passed yet"}`;
    const said = { wait, ...(unblock ? { unblock } : {}), ...((v.reasons ?? []).some((x) => x.code === "findings") ? { hasFindings: true as const } : {}) };
    return reasons.length && (v.reasons ?? []).every((x) => x.code === "findings") ? { ...said, findings: wait, findingsKey: createHash("sha1").update(JSON.stringify(v.reasons)).digest("hex").slice(0, 12) } : said;
  };
}
