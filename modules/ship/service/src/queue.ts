// Shipping through GitHub's merge queue: a ready PR on a queue branch is enqueued (github.enqueue, bound to head and base) instead of merged; once queued ship only watches (decide: "wait" while queued, "done" once it lands).
// A removal is read from facts (never GitHub's free-text reason): queued at this head, enqueue record done, and out of the queue yet open. Conflicts and a branch behind are decide's `repair`. A red required check on the merge_group run is `fix_ci` only when the base isn't red too; then the PR is enqueued once more and waits visibly. Any other removal is a visible wait.
import type { PrView } from "./handoff.ts";

export type Queued = { head: string; base: string; attempt: number; record: string; retried?: boolean };

export interface QueueFacts { groupFailing?: string[]; onBase?: string[] }

export type QueueNext =
  | { act: "nothing"; owner?: true }
  | { act: "enqueue"; attempt: number; retried?: boolean; /** The previous attempt asked again for wait-free reasons (a pending request, an unread gate): it spends no repair round. */ pending?: boolean }
  | { act: "fix_ci"; failing: string[] }
  | { act: "wait"; why: string }
  | { act: "hold"; why: string; /** GitHub's own refusal, in words for the report. */ refused?: string };

const OPEN = ["review", "owner", "approved", "claimed"];

export async function queueNext(kernel: { call(method: string, path: string): Promise<any> }, q: Queued | undefined, pr: PrView, f: QueueFacts): Promise<QueueNext> {
  if (!q || q.head !== pr.head) return { act: "enqueue", attempt: 1 };
  const r = await kernel.call("GET", `/v1/writes/${q.record}`);
  const text = String(r.outcome?.text ?? r.reason ?? "");
  if (OPEN.includes(String(r.state))) return r.state === "owner" ? { act: "nothing", owner: true } : { act: "nothing" };
  // A veto is final for this head; a head that moved meanwhile is the next round's.
  if (r.state === "rejected") return { act: "hold", why: `the enqueue at \`${pr.head.slice(0, 12)}\` was rejected (${String(r.reason ?? "no reason given").slice(0, 200)})` };
  if (/^ship-head-moved/.test(text)) return { act: "nothing" };
  // `ship-enqueue-pending`: GitHub accepted the async merge request and its result isn't terminal yet. It is asked again at the same head and reads the request already made (by its kept id), so a terminal `failed` or `enqueued` is never lost and no second request is made. `groupFailing` names the latest merge_group run, which may belong to an earlier head: never read a removal from it.
  const pending = /^ship-enqueue-pending/.test(text);
  // Not queued (a refusal, an unanswered call read back as not queued): a new attempt at the same head. Ended by a pause or stop: queued again once worked again. Any other end holds: never queued again at this head.
  // `ship-tier-pending` isn't a refusal: asked again as a wait, not a repair. Nor is a stale record the kernel couldn't file again (the
  // caller follows the one it did file): queued again against the PR as read now.
  const later = pending || r.state === "stale" || /^ship-generation|ship-tier-pending/.test(text);
  if (r.state !== "done") return later ? { act: "enqueue", attempt: q.attempt + 1, retried: q.retried, pending: true } : { act: "hold", why: `the enqueue at \`${pr.head.slice(0, 12)}\` ended ${String(r.state)}${text ? ` (${text.slice(0, 300)})` : ""}; its outcome is on record ${q.record}`, ...(/^GitHub refused to queue/.test(text) ? { refused: text.replace(/^GitHub refused to queue \S+: /, "").slice(0, 300) } : {}) };
  const onBase = new Set(f.onBase ?? []);
  const own = (f.groupFailing ?? []).filter((n) => !onBase.has(n));
  // Once re-queued for a base that was red too, its merge_group failures (the last run's, even after the base is fixed) are a wait.
  if (own.length && !q.retried) return { act: "fix_ci", failing: own };
  if (f.groupFailing?.length) {
    return q.retried
      ? { act: "wait", why: `removed from the merge queue again: ${f.groupFailing.map((n) => `\`${n}\``).join(", ")} fails on \`${pr.defaultBranch}\` too: a person queues it again (or a push does) once the base is green` }
      : { act: "enqueue", attempt: q.attempt + 1, retried: true };
  }
  return { act: "wait", why: "removed from the merge queue and waiting for a person to queue it again or push" };
}
