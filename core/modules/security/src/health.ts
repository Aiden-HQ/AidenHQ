import type { HostApi } from "@aidenhq/core-sdk";

// Security's own health: degraded while its newest recorded pass failed, cleared by the next pass that recorded no failure
// (a clean pass with nothing new to write included). The kernel's `module.health` carries it to the fleet's settler (fleet_status
// `degraded_modules`, incident `module:security`) with the failed pass's own reason; it is read from the passes table, so a
// restarted worker agrees with the last one.

const DETAIL_MAX = 300;

type Pass = { id: number; recordedAt: Date; written: number; failure: string | null };

/** The state the newest pass shows: a failure is degraded with when and why, a clean pass is ok with that pass as evidence, none says nothing. */
export function stateOf(pass: Pass | null | undefined): { state: "ok"; evidence: string } | { state: "degraded"; detail: string } | { state: "unknown" } {
  if (!pass) return { state: "unknown" };
  const at = pass.recordedAt.toISOString();
  if (pass.failure !== null) {
    const why = pass.failure.replace(/\s+/g, " ").trim();
    return { state: "degraded", detail: `the security scan pass ${pass.id} recorded ${at} failed: ${why}`.slice(0, DETAIL_MAX) };
  }
  return { state: "ok", evidence: `the security scan pass ${pass.id} recorded ${at} succeeded (written: ${pass.written})` };
}

let told: string | undefined;
let queue: Promise<void> = Promise.resolve();

/** Tells the kernel when the state changed (and once after a start, from the passes table). One at a time, so an older read never publishes after a newer one. Never fails the pass it follows. */
export function reportHealth(ctx: HostApi): Promise<void> {
  queue = queue.then(() => report(ctx));
  return queue;
}

async function report(ctx: HostApi): Promise<void> {
  try {
    const row = (await ctx.db.tx((tx) => tx.query("select id, recorded_at, written, failure from passes order by id desc limit 1"))).rows[0];
    if (!row) return;
    const pass: Pass = {
      id: Number(row.id),
      recordedAt: row.recorded_at instanceof Date ? row.recorded_at : new Date(String(row.recorded_at)),
      written: Number(row.written),
      failure: typeof row.failure === "string" ? row.failure : null,
    };
    const s = stateOf(pass);
    if (s.state === "unknown") return;
    const said = s.state === "ok" ? `ok ${s.evidence}` : `degraded ${s.detail}`;
    if (said === told) return;
    await ctx.host("module.health", s);
    told = said;
  } catch (err) {
    console.error(`security: its health could not be reported: ${err instanceof Error ? err.message : String(err)}`);
  }
}
