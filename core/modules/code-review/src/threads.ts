// Resolving the review threads of answered and dismissed findings.
import { isMap, readTool, text, type HostApi } from "@aidenhq/core-sdk";
import type { CallEffect } from "./status.ts";
import { NoRoom, hasRoom, readWithin } from "./room.ts";
import { storeTail } from "./delivery.ts";

/** The ref of a thread resolve's call: the PR, the finding, the thread's first comment. */
export const THREAD = (at: { repo: string; number: number }, finding: string, comment: number) => `thread:${at.repo}#${at.number}:${finding}:${comment}`;

/** How long an answer that came before its comment landed waits for that comment's thread. */
const THREAD_WAIT = "10 minutes";

/**
 * The review threads of answered and dismissed findings (`thread_due`, queued by `answer` and `dismiss`), resolved: per PR,
 * one read of this install's own posted comments (github's `pr_review_runs`, every page, only its own identities), then a
 * resolve of each thread a queued finding started. A finding with no comment yet waits while a review carrying it on the
 * diff is still being posted, and a while after, then leaves the queue (a body-only finding has no thread). A failed read
 * tries the PR again in five minutes.
 */
export async function resolveThreads(ctx: HostApi, position: string, room: () => boolean, budget: number): Promise<CallEffect[]> {
  const out: CallEffect[] = [];
  const prs = (await ctx.db.query("select distinct repo, number from thread_due where ready_at <= now() order by repo, number limit 20")).rows;
  for (const p of prs) {
    if (!room() || !hasRoom(ctx)) break;
    const at = { repo: text(p.repo), number: Number(p.number) };
    let roots: { finding: string; comment: number }[];
    try {
      const got = await readWithin(ctx, "reading a PR's review threads", () => readTool(ctx, "github", "pr_review_runs", at));
      roots = (isMap(got) && Array.isArray(got.comments) ? got.comments.filter(isMap) : []).flatMap((c) => (typeof c.comment === "number" ? [{ finding: text(c.finding), comment: c.comment }] : []));
    } catch (err) {
      // No room: the thread stays due, for the continuation pass to resolve.
      if (err instanceof NoRoom) break;
      console.warn(`code-review: the threads of ${at.repo}#${at.number} could not be read, tried again in 5 minutes: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
      await ctx.db.query("update thread_due set ready_at = now() + interval '5 minutes' where repo = $1 and number = $2", [at.repo, at.number]);
      continue;
    }
    const calls = await ctx.db.tx(async (tx) => {
      // `owed`: a review carrying the finding on the diff is still being posted, so its comment may yet land.
      const queued = (await tx.query(
        `select q.finding, q.settled, q.queued_at < now() - interval '${THREAD_WAIT}' as stale,
           exists (select 1 from run_findings rf join runs r on r.id = rf.run where r.repo = q.repo and r.number = q.number and rf.id = q.finding and rf.place is not null and r.status = 'done'
             and (r.posted = 'pending' or r.post_claimed_at > now() - interval '${THREAD_WAIT}')) as owed
         from thread_due q where q.repo = $1 and q.number = $2 and q.ready_at <= now() order by q.finding for update skip locked`,
        [at.repo, at.number],
      )).rows;
      const calls: CallEffect[] = [];
      for (const q of queued) {
        const finding = text(q.finding);
        const settled = new Set((Array.isArray(q.settled) ? q.settled : []).map((c) => Number(c)));
        const mine = roots.filter((r) => r.finding === finding);
        if (!mine.length && (q.owed === true || q.stale !== true)) {
          await tx.query("update thread_due set ready_at = now() + interval '5 minutes' where repo = $1 and number = $2 and finding = $3", [at.repo, at.number, finding]);
          continue;
        }
        const todo = mine.filter((r) => !settled.has(r.comment));
        if (!todo.length) {
          // Every thread GitHub has shown is settled. While a review carrying the finding on the diff may still post another,
          // keep the entry for it; otherwise the finding needs no more resolves.
          if (q.owed === true) await tx.query("update thread_due set ready_at = now() + interval '5 minutes' where repo = $1 and number = $2 and finding = $3", [at.repo, at.number, finding]);
          else await tx.query("delete from thread_due where repo = $1 and number = $2 and finding = $3", [at.repo, at.number, finding]);
          continue;
        }
        // A reply holds a bounded number of effects: what doesn't fit stays queued for the next pass.
        if (out.length + calls.length + todo.length > budget) break;
        calls.push(...todo.map((r): CallEffect => ({ position, kind: "call", connection: "github", tool: "github_pr_thread_resolve", ref: THREAD(at, finding, r.comment), args: { repo: at.repo, number: at.number, comment: r.comment } })));
        // Kept until GitHub's word on each thread (onPostOutcome); one never heard is sent again in an hour.
        await tx.query("update thread_due set ready_at = now() + interval '60 minutes' where repo = $1 and number = $2 and finding = $3", [at.repo, at.number, finding]);
      }
      await storeTail(tx, position, calls);
      return calls;
    });
    out.push(...calls);
    if (out.length >= budget) break;
  }
  return out;
}
