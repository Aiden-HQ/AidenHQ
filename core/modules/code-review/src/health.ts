import type { HostApi } from "@aidenhq/core-sdk";

// Code review's own health: degraded while its newest finished runs all failed to run (the check never started, ended with no
// receipt, or its receipt was refused), across at least two pull requests (a repository audit is not one), so one broken PR is not an outage of the module. The
// kernel's `module.health` carries it to the fleet's settler (fleet_status `degraded_modules`, incident `module:code-review`),
// with the newest run's own reason; a review that ran (a done run, or one that withheld findings) clears it. It is read from
// the runs table, so a restarted worker agrees with the last one.

/** How many finished runs, newest first, must all have failed to run before the module says so. */
export const OUTAGE_RUNS = 3;
const DETAIL_MAX = 300;

type Ended = { status: string; bare: boolean; why: string | null; pr: string; at: Date };

/** The state the newest finished runs show. `ended` is newest first. `ok` only on the evidence of a review that ran (the newest);
 *  anything short of an outage that is no such evidence (no run yet, one PR failing alone) says nothing. */
export function stateOf(ended: Ended[]): { state: "ok"; evidence: string } | { state: "degraded"; detail: string } | { state: "unknown" } {
  const broken = ended.length >= OUTAGE_RUNS && ended.slice(0, OUTAGE_RUNS).every((r) => r.status === "failed" && r.bare);
  const run = ended.slice(0, OUTAGE_RUNS);
  const prs = new Set(run.map((r) => r.pr));
  if (!broken || prs.size < 2) {
    const newest = ended[0];
    return newest && (newest.status === "done" || !newest.bare) ? { state: "ok", evidence: `the review of ${newest.pr} ran (ended ${newest.at.toISOString()})` } : { state: "unknown" };
  }
  const first = run.at(-1)?.at.toISOString() ?? "";
  const head = `the last ${OUTAGE_RUNS} review checks failed to run across ${prs.size} PRs (since ${first}); the latest: `;
  return { state: "degraded", detail: `${head}${(run[0]?.why ?? "no reason recorded").replace(/\s+/g, " ")}`.slice(0, DETAIL_MAX) };
}

let told: string | undefined;
let queue: Promise<void> = Promise.resolve();

/** Tells the kernel when the state changed (and once after a start, from the runs table). One at a time, so an older read never publishes after a newer one. Never fails the pass it follows. */
export function reportHealth(ctx: HostApi): Promise<void> {
  queue = queue.then(() => report(ctx));
  return queue;
}

async function report(ctx: HostApi): Promise<void> {
  try {
    const rows = (await ctx.db.tx((tx) => tx.query("select status, receipt is null as bare, why, repo || '#' || number as pr, ended_at from runs where ended_at is not null and number > 0 and status in ('done', 'failed') order by ended_at desc limit $1", [OUTAGE_RUNS]))).rows;
    const s = stateOf(rows.map((r) => ({ status: String(r.status), bare: r.bare === true, why: typeof r.why === "string" ? r.why : null, pr: String(r.pr), at: r.ended_at instanceof Date ? r.ended_at : new Date(String(r.ended_at)) })));
    if (s.state === "unknown") return;
    const said = s.state === "ok" ? "ok" : `degraded ${s.detail}`;
    if (said === told) return;
    await ctx.host("module.health", s);
    told = said;
  } catch (err) {
    console.error(`code-review: its health could not be reported: ${err instanceof Error ? err.message : String(err)}`);
  }
}
