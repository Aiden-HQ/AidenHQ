import pg from "pg";
import { z } from "zod";
import type { Store } from "../store/index.ts";
import { log } from "../kinds/index.ts";

const LAG_ALERT_SECONDS = 6 * 3600;

/** Seconds the oldest finished run has outlived the `runs` queue's TTL: 0 when nothing is due, so a cleanup that keeps pace reads 0. */
export async function cleanupLag(store: Store): Promise<number> {
  const { rows } = await store.pool.query(
    `select coalesce(extract(epoch from absurd.current_time() - min(case t.state when 'completed' then r.completed_at when 'failed' then r.failed_at else t.cancelled_at end)
             - (select cleanup_ttl from absurd.queues where queue_name = 'runs')), 0) as behind
       from absurd.t_runs t left join absurd.r_runs r on r.run_id = t.last_attempt_run
      where t.state in ('completed', 'failed', 'cancelled')`,
  );
  return Math.max(0, z.coerce.number().parse(rows[0]?.behind));
}

/**
 * The engine's housekeeping, run by the scheduler's retention pass: expired runs and their journals go, and (with an owner
 * connection) next week's partitions exist before rollover. Detaching runs outside a transaction block on the owner
 * connection, so the app role never holds DDL rights. Every `absurd.*` name lives under `engine/` (ADR 0025).
 */
export async function engineUpkeep(store: Store, owner?: Store): Promise<void> {
  await store.pool.query("select * from absurd.cleanup_all_queues()");
  const behind = await cleanupLag(store);
  if (behind > LAG_ALERT_SECONDS) log("error", "engine", `cleanup is ${Math.round(behind / 3600)} h behind: finished runs older than the queue's TTL are not being removed as fast as they arrive`);
  if (!owner) return;
  await owner.pool.query("select absurd.ensure_partitions()");
  const { rows } = await owner.pool.query("select parent_table, partition_table from absurd.list_detach_candidates()");
  for (const r of rows.map((x) => z.object({ parent_table: z.string(), partition_table: z.string() }).parse(x))) {
    await owner.pool.query(`alter table absurd.${pg.escapeIdentifier(r.parent_table)} detach partition absurd.${pg.escapeIdentifier(r.partition_table)} concurrently`);
  }
}
