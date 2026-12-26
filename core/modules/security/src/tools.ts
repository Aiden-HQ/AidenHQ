import { z, type HostApi } from "@aidenhq/core-sdk";
import { parsed } from "./judge.ts";
import { recordRound } from "./rounds.ts";

/** Records a finished round (its checks' passes, verified and merged) as one pass, once: a second call for the same round does nothing. */
export async function recordScan(input: unknown, ctx: HostApi): Promise<unknown> {
  return recordRound(ctx, parsed(z.strictObject({ round: z.number().int().min(1) }), input).round);
}

/** The scanner's state, always with why: a missing pass says what the scan is waiting on, never a bare null. */
export async function scanStatus(_input: unknown, ctx: HostApi): Promise<unknown> {
  const pass = (await ctx.db.query("select recorded_at, finished_at, written, failure, notes from passes order by id desc limit 1")).rows[0];
  const counts = (await ctx.db.query("select severity, count(*)::int as n from findings where present and out_of_scope_reason is null and (verdict is distinct from 'not-affected') group by severity order by severity")).rows;
  const round = (await ctx.db.query("select r.started_at, r.recorded_at, count(s.*)::int as total, count(s.*) filter (where s.status in ('done', 'failed'))::int as ended from rounds r left join scans s on s.round = r.id group by r.id order by r.id desc limit 1")).rows[0];
  const last = pass ? { recorded_at: pass.recorded_at, finished_at: pass.finished_at, written: pass.written, failure: pass.failure, notes: pass.notes } : null;
  const [state, why] = round && !round.recorded_at
    ? ["running", `a scan round started ${String(round.started_at)}: ${round.ended} of ${round.total} checks have ended`]
    : !pass
      ? ["not_started", "no scan has been recorded yet: a round starts at the next hourly tick, and its pass is recorded when its last check ends"]
      : pass.failure
        ? ["failed", String(pass.failure)]
        : ["idle", "the last round was recorded; the next starts about 20 hours after it began"];
  return { state, why, last_pass: last, open: Object.fromEntries(counts.map((c) => [String(c.severity), c.n])) };
}
