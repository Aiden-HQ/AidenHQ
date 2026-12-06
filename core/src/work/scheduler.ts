import { Cron } from "croner";
import pg from "pg";
import { z } from "zod";
import { prune } from "../events/index.ts";
import { AgentId, AttemptId, Authority, TaskId, WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { end } from "./attempt.ts";
import { serialPass } from "./loop.ts";
import { applyPending, createTask, type W, type WorkDeps } from "./tasks.ts";

const DAY = 86_400_000;
const Key = z.object({ workspace_id: WorkspaceId, agent_id: AgentId, task_id: TaskId });
const Orphan = Key.extend({ live_run: AttemptId });
const RunRow = z.object({ fence: z.number(), authority: Authority });
const Schedule = z.object({ workspace_id: WorkspaceId, id: z.uuid(), agent_id: AgentId, task_template: z.object({ title: z.string(), body: z.string().default("") }), cron: z.string(), tz: z.string(), next_at: z.date(), last_slot: z.date().nullable() });

// `due` adds another module's due pass to this one loop (the source runner's spawns), and `retain` its hourly retention.
export function startScheduler(store: Store, deps: WorkDeps, o: { backstopMs?: number; owner?: Store; reconcile?: () => Promise<void>; due?: () => Promise<void>; retain?: () => Promise<void> } = {}) {
  const inWs = <T>(ws: WorkspaceId, fn: (w: W) => Promise<T>) => store.tx((tx) => fn({ ...deps, tx, ws }));
  let lastRetention = 0;
  let lastReconcile = 0;
  let reconciling: Promise<void> | undefined;

  const due = async () => {
    const now = deps.now();
    const { rows } = await store.pool.query(
      `select workspace_id, agent_id, task_id from core.pending
       where live_run is null and revision > acked and due_at <= $1 and (failed_rev is null or revision > failed_rev)
         -- Agents already at max_parallel are skipped here so they never crowd the batch; the spawn rechecks under lock.
         and (select count(*) from core.pending q join absurd.t_runs r on r.task_id::text = q.live_run
              where q.workspace_id = core.pending.workspace_id and q.agent_id = core.pending.agent_id and r.state in ('pending', 'running'))
             < (select max_parallel from core.agents g where g.workspace_id = core.pending.workspace_id and g.id = core.pending.agent_id)
       limit 500`,
      [now],
    );
    for (const r of rows.map((x) => Key.parse(x))) await inWs(r.workspace_id, (w) => applyPending(w, { agent: r.agent_id, task: r.task_id }, { kind: "due", now }));
    // A run killed on its last engine try never reaches its handler's catch: settle it as failed (A6, P4) here.
    const orphans = await store.pool.query(
      `select p.workspace_id, p.agent_id, p.task_id, p.live_run from core.pending p
       join absurd.t_runs t on t.task_id::text = p.live_run where t.state = 'failed' limit 500`,
    );
    for (const r of orphans.rows.map((x) => Orphan.parse(x))) {
      await inWs(r.workspace_id, async (w) => {
        const run = await w.tx.query("select fence, authority from core.attempts where workspace_id = $1 and id = $2 and state = 'running'", [w.ws, r.live_run]);
        const a = RunRow.safeParse(run.rows[0]);
        if (!a.success) return void (await applyPending(w, { agent: r.agent_id, task: r.task_id }, { kind: "failed", run: r.live_run, now }));
        const ref = { ws: w.ws, agent: r.agent_id, task: r.task_id, attempt: r.live_run, fence: a.data.fence, authority: a.data.authority };
        await end(w, ref, { state: "failed", why: "engine retries exhausted", actor: { kind: "system" } });
      });
    }
  };

  // Every missed slot fires once (a paused schedule files nothing): the schedule row is locked, each slot files one task, and the cursor moves with it.
  const schedules = async () => {
    const now = deps.now();
    const { rows } = await store.pool.query("select workspace_id, id from core.schedules where next_at <= $1 and not paused", [now]);
    for (const r of rows.map((x) => Key.pick({ workspace_id: true }).extend({ id: z.uuid() }).parse(x))) {
      await inWs(r.workspace_id, async (w) => {
        const locked = await w.tx.query("select * from core.schedules where workspace_id = $1 and id = $2 and next_at <= $3 and not paused for update skip locked", [w.ws, r.id, now]);
        if (!locked.rowCount) return;
        const s = Schedule.parse(locked.rows[0]);
        const cron = new Cron(s.cron, { timezone: s.tz });
        let slot: Date | null = s.last_slot ? cron.nextRun(s.last_slot) : s.next_at;
        let last = s.last_slot;
        while (slot && slot <= now) {
          const by = { kind: "schedule" as const, schedule: s.id };
          await createTask(w, { ...s.task_template, assignee: { agent: s.agent_id }, by, authority: "owner", input: { key: `schedule:${s.id}:${slot.toISOString()}`, body: { kind: "schedule", slot: slot.toISOString() } } });
          last = slot;
          slot = cron.nextRun(slot);
        }
        await w.tx.query("update core.schedules set last_slot = $3, next_at = $4 where workspace_id = $1 and id = $2", [w.ws, s.id, last, slot ?? new Date(8.64e15)]);
      });
    }
  };

  // Deduplication metadata follows its work item and goes only once the item is terminal and past the window; domain rows
  // (tasks, comments, attachments) are never pruned here.
  const retention = async () => {
    const now = deps.now().getTime();
    const events = new Date(now - 14 * DAY);
    const record = new Date(now - 62 * DAY);
    const wss = await store.pool.query("select id from core.workspaces");
    for (const ws of wss.rows.map((r) => WorkspaceId.parse(r.id))) {
      await prune(store, ws, events);
      await inWs(ws, async (w) => {
        // A task keeps the total of what is pruned, so its spend cap holds however old its calls are. The delete and the
        // sum are one statement, so two passes never count the same row twice.
        await w.tx.query(
          `with gone as (delete from core.spend where workspace_id = $1 and status <> 'reserved' and at < $2 returning attempt_id, cost_usd)
           insert into core.task_spend_pruned (workspace_id, task_id, usd)
           select $1, a.task_id, sum(coalesce(g.cost_usd, 0)) from gone g join core.attempts a on a.workspace_id = $1 and a.id = g.attempt_id group by a.task_id
           on conflict (workspace_id, task_id) do update set usd = core.task_spend_pruned.usd + excluded.usd`,
          [ws, record],
        );
        await w.tx.query(
          `create temp table gone on commit drop as
             select id, origin_key from core.work_items where workspace_id = $1 and state in ('done', 'abandoned') and ended_at < $2`,
          [ws, record],
        );
        await w.tx.query("delete from core.effects e using gone g where e.workspace_id = $1 and e.work_item = g.id", [ws]);
        await w.tx.query("delete from core.model_outputs m using gone g where m.workspace_id = $1 and m.work_item = g.id", [ws]);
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
    if (o.retain) await o.retain();
    await store.pool.query("select * from absurd.cleanup_all_queues()");
    if (o.owner) await partitionUpkeep(o.owner);
  };

  const loop = serialPass(
    "scheduler",
    async () => {
      await due();
      await schedules();
      if (o.due) await o.due();
      // Reconciliation waits on vendors, so it runs beside the pass: a slow vendor never holds up due work or routines.
      if (o.reconcile && !reconciling && Date.now() - lastReconcile >= 60_000) {
        lastReconcile = Date.now();
        reconciling = o
          .reconcile()
          .catch((err: unknown) => console.error("scheduler: reconcile failed", err))
          .finally(() => {
            reconciling = undefined;
          });
      }
      if (Date.now() - lastRetention >= 3_600_000) {
        lastRetention = Date.now();
        await retention();
      }
    },
    o.backstopMs ?? 1000,
  );
  return {
    pass: loop.run,
    retention,
    async close() {
      await loop.close();
      await reconciling;
    },
  };
}

// Only for a partitioned queue: next week's partitions exist before rollover, and detaching runs outside a transaction
// block on an owner connection, so the worker's app role never holds DDL rights.
export async function partitionUpkeep(owner: Store) {
  await owner.pool.query("select absurd.ensure_partitions()");
  const { rows } = await owner.pool.query("select parent_table, partition_table from absurd.list_detach_candidates()");
  for (const r of rows.map((x) => z.object({ parent_table: z.string(), partition_table: z.string() }).parse(x))) {
    await owner.pool.query(`alter table absurd.${pg.escapeIdentifier(r.parent_table)} detach partition absurd.${pg.escapeIdentifier(r.partition_table)} concurrently`);
  }
}
