-- The cutover is gone: its schema goes, without CASCADE (nothing else depends on it). The install's day totals of spend it
-- carried (no task: a task's were folded into `core.task_spend_pruned` at the checkpoint) stay, as `core.spend_days`, which the
-- month's limits and the ledger read and retention ages out like the ledger. `core.write_ops.legacy` is not the cutover's.
insert into core.task_spend_pruned (workspace_id, task_id, usd)
  select i.workspace_id, i.task_id, sum(i.usd) from core.spend_imported i join core.tasks t on t.workspace_id = i.workspace_id and t.id = i.task_id
   group by i.workspace_id, i.task_id
  on conflict (workspace_id, task_id) do update set usd = core.task_spend_pruned.usd + excluded.usd;
delete from core.spend_imported where task_id is not null;
create or replace view core.ledger as
  select s.workspace_id, s.id, s.attempt_id, s.step, s.try, s.status, s.day, s.model, s.generation_id, s.at,
         case when s.status = 'estimated' then 0
              when s.status <> 'reserved' then s.cost_usd
              when a.state = 'running' or (s.attempt_id is null and s.at >= now() - interval '15 minutes')
                or exists (select 1 from core.sandboxes x where x.workspace_id = s.workspace_id and x.envelope = coalesce(s.parent_id, s.id) and x.state not in ('exited', 'collected'))
              then case when s.parent_id is not null then s.reserved_usd
                        else greatest(0, s.reserved_usd - coalesce((select sum(coalesce(c.cost_usd, c.reserved_usd)) from core.spend c
                                                                   where c.workspace_id = s.workspace_id and c.parent_id = s.id), 0)) end
              else 0 end as usd
  from core.spend s left join core.attempts a on a.workspace_id = s.workspace_id and a.id = s.attempt_id
  union all
  select i.workspace_id, null::uuid, null::text, 'imported', 0, 'settled', i.day, null::text, null::text, i.day::timestamptz, i.usd
  from core.spend_imported i;
alter table core.spend_imported drop column task_id;
alter table core.spend_imported rename to spend_days;
alter table core.spend_days add constraint spend_days_workspace_id_day_agent_id_key unique nulls not distinct (workspace_id, day, agent_id);

drop index core.writes_legacy;
delete from core.upgrade_problems where scope = 'cutover';
drop table cutover.deferred_fks, cutover.idmap, cutover.obligations, cutover.report, cutover.runs, cutover.seqmap;
drop schema cutover;
