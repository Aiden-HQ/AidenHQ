-- The module whose own subscriber filed a task, stored once on it. The kernel sets it only on a subscriber's create_task that
-- inserts the task (a filing that deduplicated onto another task never writes it). Tasks filed before this were found from
-- the create_task effect that inserted them (`fx.at = t.created_at`), through the subscriber input it put on the task, or,
-- for a filing parked on a team with no input, through the subscription its key names (sub:<subscription>:...).
alter table core.tasks add column if not exists filed_by text;

update core.tasks t set filed_by = f.module
  from (
    select distinct on (fx.workspace_id, fx.ref_id) fx.workspace_id, fx.ref_id, coalesce(fi.body->>'module', s.module) as module
      from core.effects fx
      join core.tasks ft on ft.workspace_id = fx.workspace_id and ft.id::text = fx.ref_id and ft.created_at = fx.at
      left join core.inputs fi on fi.workspace_id = fx.workspace_id and fi.task_id = ft.id and fi.key = fx.effect_key and fi.body->>'kind' = 'subscriber'
      left join core.subscriptions s on s.workspace_id = fx.workspace_id and s.owner_kind = 'module' and fx.effect_key like 'sub:' || s.id::text || ':%'
     where fx.kind = 'create_task' and coalesce(fi.body->>'module', s.module) is not null
     order by fx.workspace_id, fx.ref_id, fx.at, fx.effect_key
  ) f
 where t.workspace_id = f.workspace_id and t.id::text = f.ref_id and t.filed_by is null;
