import type { HostApi } from "@aidenhq/core-sdk";

// Security's own health: degraded while its newest recorded pass failed, cleared by the next pass that recorded no failure
// and actually scanned an inventory (`finished_at`; a clean pass with nothing new to write included). The kernel's
// `module.health` carries it to the fleet's settler (fleet_status `degraded_modules`, incident `module:security`) with the
// failed pass's own reason; it is read from the passes table, so a restarted worker agrees with the last one. Publications
// are serialized in the database, under the same transaction as the read, so a worker being replaced cannot publish an older
// pass after a newer one.

const DETAIL_MAX = 300;
const LOCK = "security.health";

type Pass = { id: number; recordedAt: Date; finishedAt: Date | null; written: number; failure: string | null };

/** The state the newest pass shows: a failure is degraded with when and why, a clean pass that scanned an inventory is ok with
 *  that pass and its inventory as evidence, none (or a pass with no inventory: nothing was scanned) says nothing. */
export function stateOf(pass: Pass | null | undefined): { state: "ok"; evidence: string } | { state: "degraded"; detail: string } | { state: "unknown" } {
  if (!pass) return { state: "unknown" };
  const at = pass.recordedAt.toISOString();
  if (pass.failure !== null) {
    const why = pass.failure.replace(/\s+/g, " ").trim();
    return { state: "degraded", detail: `the security scan pass ${pass.id} recorded ${at} failed: ${why}`.slice(0, DETAIL_MAX) };
  }
  // `finishedAt` is the inventory the pass settled: null when the SBOM directory or its index was missing, so the pass
  // scanned nothing and is no evidence that an earlier failure recovered.
  if (pass.finishedAt === null) return { state: "unknown" };
  return { state: "ok", evidence: `the security scan pass ${pass.id} recorded ${at} succeeded (inventory finished ${pass.finishedAt.toISOString()}, written: ${pass.written})` };
}

/** Tells the kernel the state from the newest pass. The advisory lock is held from the read through the publication, so
 *  reports from different workers serialize and an older read never lands after a newer one; there is no worker-local cache
 *  of what was told, so a later report always corrects the kernel. Never fails the pass it follows. */
export async function reportHealth(ctx: HostApi): Promise<void> {
  try {
    await ctx.db.tx(async ({ query }) => {
      await query("select pg_advisory_xact_lock(hashtext($1))", [LOCK]);
      const row = (await query("select id, recorded_at, finished_at, written, failure from passes order by id desc limit 1")).rows[0];
      if (!row) return;
      const pass: Pass = {
        id: Number(row.id),
        recordedAt: row.recorded_at instanceof Date ? row.recorded_at : new Date(String(row.recorded_at)),
        finishedAt: row.finished_at === null || row.finished_at === undefined ? null : row.finished_at instanceof Date ? row.finished_at : new Date(String(row.finished_at)),
        written: Number(row.written),
        failure: typeof row.failure === "string" ? row.failure : null,
      };
      const s = stateOf(pass);
      if (s.state === "unknown") return;
      await ctx.host("module.health", s);
    });
  } catch (err) {
    console.error(`security: its health could not be reported: ${err instanceof Error ? err.message : String(err)}`);
  }
}
