-- The legacy spend a cut-over task carried (`core.spend_imported` rows with a task) joins what retention keeps for that task, so
-- its whole-life cap reads one store. The install's own legacy days (no task) stay where they are: the month's limits and the
-- ledger still read them.
insert into core.task_spend_pruned (workspace_id, task_id, usd)
  select i.workspace_id, i.task_id, sum(i.usd) from core.spend_imported i join core.tasks t on t.workspace_id = i.workspace_id and t.id = i.task_id
   group by i.workspace_id, i.task_id
  on conflict (workspace_id, task_id) do update set usd = core.task_spend_pruned.usd + excluded.usd;
delete from core.spend_imported where task_id is not null;
