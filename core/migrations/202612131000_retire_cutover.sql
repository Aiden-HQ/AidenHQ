-- The install's day totals of spend the cutover carried (no task; a task's rows join `core.task_spend_pruned`, as at the
-- checkpoint) move to `core.spend_days`, which the month's limits and the ledger read and retention ages out like the ledger.
-- Expand only: `core.spend_imported`, the `cutover` schema and `writes_legacy` stay for the release before this one, which still
-- reads them; a later release drops them.
create table core.spend_days (
  workspace_id uuid not null references core.workspaces(id),
  day date not null,
  agent_id uuid,
  usd numeric not null check (usd >= 0),
  unique nulls not distinct (workspace_id, day, agent_id),
  foreign key (workspace_id, agent_id) references core.agents(workspace_id, id)
);
grant select, insert, update, delete on core.spend_days to aidenhq_app;
-- A task's rows an import wrote after the checkpoint's fold go the same way, so the task caps (which read only the pruned total) keep them.
insert into core.task_spend_pruned (workspace_id, task_id, usd)
  select i.workspace_id, i.task_id, sum(i.usd) from core.spend_imported i join core.tasks t on t.workspace_id = i.workspace_id and t.id = i.task_id
   group by i.workspace_id, i.task_id
  on conflict (workspace_id, task_id) do update set usd = core.task_spend_pruned.usd + excluded.usd;
delete from core.spend_imported where task_id is not null;
insert into core.spend_days (workspace_id, day, agent_id, usd)
  select workspace_id, day, agent_id, sum(usd) from core.spend_imported where task_id is null group by workspace_id, day, agent_id;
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
  from core.spend_days i;
