import pg from "pg";
import { z } from "zod";
import type { Store } from "../store/index.ts";

/**
 * The engine's housekeeping, run by the scheduler's retention pass: expired runs and their journals go, and (with an owner
 * connection) next week's partitions exist before rollover. Detaching runs outside a transaction block on the owner
 * connection, so the app role never holds DDL rights. Every `absurd.*` name lives under `engine/` (ADR 0025).
 */
export async function engineUpkeep(store: Store, owner?: Store): Promise<void> {
  await store.pool.query("select * from absurd.cleanup_all_queues()");
  if (!owner) return;
  await owner.pool.query("select absurd.ensure_partitions()");
  const { rows } = await owner.pool.query("select parent_table, partition_table from absurd.list_detach_candidates()");
  for (const r of rows.map((x) => z.object({ parent_table: z.string(), partition_table: z.string() }).parse(x))) {
    await owner.pool.query(`alter table absurd.${pg.escapeIdentifier(r.parent_table)} detach partition absurd.${pg.escapeIdentifier(r.partition_table)} concurrently`);
  }
}
