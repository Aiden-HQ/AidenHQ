import { engineUpkeep } from "../engine/index.ts";
import { LOG_DAYS, prune, pruneKeys } from "../events/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { workspaces, type Store } from "../store/index.ts";
import type { W, WorkDeps } from "./tasks.ts";

const DAY = 86_400_000;
/** How long spend rows (and the other run records) are kept: the Board's cost windows reach no further. */
export const RECORD_DAYS = 62;
/** A finished work item's model outputs (transcripts) are kept this long: the run-history rule, shorter than the record's own window. */
const OUTPUT_DAYS = 30;
const OUTPUT_BATCH = 5000;
const OUTPUT_BATCHES = 50;

/** A transaction in one workspace, under the scheduler's statement and lock bounds. */
export type InWs = <T>(ws: WorkspaceId, fn: (w: W) => Promise<T>) => Promise<T>;

// Model outputs (and the tool calls a run recorded) go OUTPUT_DAYS after their work item ends (the rest of its record keeps RECORD_DAYS). Batches keep each delete short;
// a pass takes at most OUTPUT_BATCHES of them and the next hour's continues.
async function prunedOutputs(store: Store, before: Date): Promise<void> {
  for (const ws of await workspaces(store)) {
    for (let i = 0; i < OUTPUT_BATCHES; i++) {
      const done = await store.pool.query(
        `delete from core.model_outputs where ctid = any(array(
           select m.ctid from core.work_items i join core.model_outputs m on m.workspace_id = i.workspace_id and m.work_item = i.id
            where i.workspace_id = $1 and i.state in ('done', 'abandoned') and i.ended_at < $2 limit $3))`,
        [ws, before, OUTPUT_BATCH],
      );
      if ((done.rowCount ?? 0) < OUTPUT_BATCH) break;
    }
    // A run's recorded tool calls go with its outputs.
    for (let i = 0; i < OUTPUT_BATCHES; i++) {
      const done = await store.pool.query(
        `delete from core.tool_calls where ctid = any(array(
           select c.ctid from core.work_items i join core.tool_calls c on c.workspace_id = i.workspace_id and c.work_item = i.id
            where i.workspace_id = $1 and i.state in ('done', 'abandoned') and i.ended_at < $2 limit $3))`,
        [ws, before, OUTPUT_BATCH],
      );
      if ((done.rowCount ?? 0) < OUTPUT_BATCH) break;
    }
  }
}

// Deduplication metadata follows its work item and goes only once the item is terminal and past the window; domain rows
// (tasks, comments, attachments) are never pruned here.
export async function retain(store: Store, deps: WorkDeps, inWs: InWs, o: { owner?: Store; retain?: () => Promise<void> }): Promise<void> {
  const now = deps.now().getTime();
  const events = new Date(now - LOG_DAYS * DAY);
  const record = new Date(now - RECORD_DAYS * DAY);
  for (const ws of await workspaces(store)) {
    await prune(store, ws, events);
    // Receipts outlive the log: an announcement re-read within 30 days is still known.
    await pruneKeys(store, ws, new Date(now - 30 * DAY));
    // Flow's churn keeps the window its read needs (30 days of maturing and 30 of rewrites) and a margin.
    await store.pool.query("delete from core.flow_churn where workspace_id = $1 and merged_at < $2", [ws, new Date(now - 120 * DAY)]);
    // The tool ranking reads the 30 days before a run's day (the loop's tail.ts RANK_DAYS); older counts go.
    await store.pool.query("delete from core.tool_use where workspace_id = $1 and day < $2::date", [ws, new Date(now - 31 * DAY).toISOString().slice(0, 10)]);
    // A file staged for a message that never landed (its reply refused) goes after a day.
    await store.pool.query("delete from core.staged_files where workspace_id = $1 and created_at < $2", [ws, new Date(now - DAY)]);
    await inWs(ws, async (w) => {
      // A task keeps the total of what is pruned, so its spend cap holds however old its calls are. The delete and the
      // sum are one statement, so two passes never count the same row twice.
      await w.tx.query(
        // An estimate was never a price: it rolls up as nothing, so a row retention reaches before the reconciler does never counts.
        `with gone as (delete from core.spend where workspace_id = $1 and status <> 'reserved' and at < $2 returning attempt_id, cost_usd, status)
         insert into core.task_spend_pruned (workspace_id, task_id, usd)
         select $1, a.task_id, sum(case when g.status = 'estimated' then 0 else coalesce(g.cost_usd, 0) end) from gone g join core.attempts a on a.workspace_id = $1 and a.id = g.attempt_id group by a.task_id
         on conflict (workspace_id, task_id) do update set usd = core.task_spend_pruned.usd + excluded.usd`,
        [ws, record],
      );
      // Imported spend (E8-4) ages out with the ledger; a task's imported total moves to its pruned total like a call's cost.
      await w.tx.query(
        `with gone as (delete from core.spend_imported where workspace_id = $1 and day < $2::date returning task_id, usd)
         insert into core.task_spend_pruned (workspace_id, task_id, usd)
         select $1, task_id, sum(usd) from gone where task_id is not null group by task_id
         on conflict (workspace_id, task_id) do update set usd = core.task_spend_pruned.usd + excluded.usd`,
        [ws, record],
      );
      await w.tx.query(
        `create temp table gone on commit drop as
           select id, origin_key from core.work_items where workspace_id = $1 and state in ('done', 'abandoned') and ended_at < $2`,
        [ws, record],
      );
      // An episode's claim (a report made) outlives its record: the task may still be open, and the report is not made again.
      await w.tx.query("delete from core.effects e using gone g where e.workspace_id = $1 and e.work_item = g.id and e.kind <> 'episode'", [ws]);
      await w.tx.query("delete from core.wait_results r using gone g where r.workspace_id = $1 and starts_with(r.wait, g.origin_key || ':')", [ws]);
      await w.tx.query("delete from core.contexts c using gone g where c.workspace_id = $1 and c.work_item = g.id", [ws]);
      await w.tx.query("delete from core.context_prefixes p where p.workspace_id = $1 and not exists (select 1 from core.contexts c where c.workspace_id = p.workspace_id and c.prefix_rev = p.rev)", [ws]);
      // A write that has not settled (its delivery unknown, or still in flight) stays with its attempt until the owner
      // resolves it, however old: resolving it reads both.
      await w.tx.query(
        `create temp table gone_writes on commit drop as
           select x.id, x.attempt_id from core.writes x join core.attempts a on a.workspace_id = x.workspace_id and a.id = x.attempt_id join gone g on g.id = a.work_item
           where x.workspace_id = $1 and x.state in ('delivered', 'failed', 'refused', 'cancelled')`,
        [ws],
      );
      await w.tx.query("delete from core.decisions d using gone_writes x where d.workspace_id = $1 and d.write_id = x.id", [ws]);
      await w.tx.query("delete from core.writes x using gone_writes g where x.workspace_id = $1 and x.id = g.id", [ws]);
      await w.tx.query(
        `delete from core.attempts a using gone g where a.workspace_id = $1 and a.work_item = g.id
           and not exists (select 1 from core.writes x where x.workspace_id = a.workspace_id and x.attempt_id = a.id)
           and not exists (select 1 from core.spend s where s.workspace_id = a.workspace_id and s.attempt_id = a.id)`,
        [ws],
      );
    });
  }
  await prunedOutputs(store, new Date(now - OUTPUT_DAYS * DAY));
  if (o.retain) await o.retain();
  await engineUpkeep(store, o.owner);
}
