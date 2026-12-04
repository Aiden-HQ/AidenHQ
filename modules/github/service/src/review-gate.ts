// Code review's API for a gated repo (code_review: a mandatory combo, compiled into GITHUB_REVIEW_GATED), with this module's own token: whether the repo is gated (undefined: not), the findings' words and key for ship's repair, and the pass a Tier 0 product merge and the merge queue's enqueue rest on. Readiness itself is the head's `aidenhq/review` status (merge-gate.ts decide), never this answer. Ungated repos never call it.

import { createHash } from "node:crypto";

/** undefined: not gated (may merge); pass; wait: why not yet (or unreachable); `findings`: only open important findings remain, none running or queued: the author's to fix. A repo code review says it doesn't watch is undefined too: no review is coming, so the gate must not wait on one. */
export type ReviewGate = (repo: string, number: number, head: string, live?: { base?: string; association?: string }) => Promise<undefined | { pass: true; /** the head's risk tier needs no review: it passed without one */ unreviewed?: true } | { wait: string; /** how each reason unblocks, for an agent or the merge card: ship never prints it */ unblock?: string; findings?: string; findingsKey?: string; /** some reason is an open finding (findings is set only when all are) */ hasFindings?: true; /** some reason is this PR's to act on (a failed or unposted review, the spend limit, a skip, a backlog PR), not a review still to come */ needsAction?: true }>;

/** The reasons this PR's own to act on: a review past its retries or unposted, the spend limit, a skip, a backlog PR. A review still running or not started waits rather than wakes. */
const ACTIONS = new Set(["failed", "not_posted", "spend_limit", "not_reviewed", "backlog"]);

export function createReviewGate(o: { gated: string[]; url: string; key: () => string; fetchFn?: typeof fetch }): ReviewGate {
  // `owner/name`, `owner/*` (every repo of an org) and `!owner/name` (a repo of such an org that code review doesn't gate).
  const gated = new Set(o.gated.map((r) => r.toLowerCase()));
  const isGated = (repo: string) => !gated.has(`!${repo}`) && (gated.has(repo) || gated.has(`${repo.split("/")[0]}/*`));
  const fetchFn = o.fetchFn ?? fetch;
  // The same words for every failure, so a wait reported each pass reads (and keys) the same until code review answers.
  const unreachable = () => ({ wait: "code review can't be reached: the merge waits until it answers" });
  return async (repo, number, head, live = {}) => {
    if (!isGated(repo.toLowerCase())) return undefined;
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
    const v = (await r.json().catch(() => ({}))) as { verdict?: string; requires_review?: boolean; unwatched?: boolean; reasons?: { code?: string; text?: string; unblock?: string }[] };
    if (!r.ok) return { wait: `code review answered ${r.status}` };
    // Code review says it doesn't watch the repo (an unlisted fork of the fleet org, say): no `aidenhq/review` status will ever come, so
    // requiring one would wait forever. Only its confirmed answer counts, never a failed read or a repo still being listed.
    if (v.unwatched === true) return undefined;
    // A head whose risk tier needs no review passes too, but says so: no mandatory review covered it (productMergeEligible).
    if (v.verdict === "pass") return v.requires_review === false ? { pass: true, unreviewed: true } : { pass: true };
    const reasons = (v.reasons ?? []).map((x) => String(x.text ?? "").slice(0, 600));
    const unblock = (v.reasons ?? []).flatMap((x) => (x.unblock ? [String(x.unblock).slice(0, 300)] : [])).join("; ");
    const wait = `code review: ${reasons.join("; ") || "not passed yet"}`;
    const findings = (v.reasons ?? []).filter((x) => x.code === "findings");
    // The key names the findings beside a mixed reason too: a new finding at one head is a new fix_review, never deduplicated as the earlier set. Only the findings count: a sibling PR's review progressing from queued to running to posting changes the reasons but not the finding, and must not spend a fix round.
    const key = findings.length ? createHash("sha1").update(JSON.stringify(findings)).digest("hex").slice(0, 12) : undefined;
    const said = { wait, ...(unblock ? { unblock } : {}), ...(findings.length ? { hasFindings: true as const } : {}), ...((v.reasons ?? []).some((x) => ACTIONS.has(String(x.code))) ? { needsAction: true as const } : {}), ...(key ? { findingsKey: key } : {}) };
    return reasons.length && findings.length === reasons.length ? { ...said, findings: wait } : said;
  };
}
