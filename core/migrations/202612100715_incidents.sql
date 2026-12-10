-- Open tasks the monitoring module's subscribers filed become the kernel's incidents (`src/work/incidents.ts`), so the new
-- producers find, recur and resolve them instead of filing a second task. Alertmanager's `alert:<fingerprint>:<start>` is the
-- monitoring module's `alert:<fingerprint>`; the updater's `alert:host:service:<core|module>:<name>:<since>:<at>` is its
-- `service:<name>`; the runners' `alert:host:ci-runners-<org>-<since>:<at>` is theirs. One task per cause (the newest); any other
-- open filing (an hourly disk alert, a model alert) stays a plain task its agent closes.
with filed as (
  select t.workspace_id, t.id, t.created_at, m.marker
  from core.tasks t
  join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker like 'alert:%'
  where t.status in ('open', 'waiting_owner')
    and exists (select 1 from core.effects fx join core.inputs fi on fi.workspace_id = fx.workspace_id and fi.task_id = t.id and fi.key = fx.effect_key
                where fx.workspace_id = t.workspace_id and fx.kind = 'create_task' and fx.ref_id = t.id::text and fi.body->>'kind' = 'subscriber' and fi.body->>'module' = 'monitoring')
), parsed as (
  select workspace_id, id, created_at,
    case
      when marker ~ '^alert:host:service:(core|module):[^:]+:[0-9]+:' then 'core:updater'
      when marker ~ '^alert:host:ci-runners-.+-[0-9]+:' then 'core:runners'
      when marker !~ '^alert:host:' and marker ~ '^alert:[^:]+:' then 'monitoring'
    end as producer,
    case
      when marker ~ '^alert:host:service:(core|module):[^:]+:[0-9]+:' then 'service:' || substring(marker from '^alert:host:service:(?:core|module):([^:]+):')
      when marker ~ '^alert:host:ci-runners-.+-[0-9]+:' then 'ci-runners:' || substring(marker from '^alert:host:ci-runners-(.+)-[0-9]+:')
      when marker !~ '^alert:host:' then 'alert:' || substring(marker from '^alert:([^:]+):')
    end as cause,
    case
      when marker ~ '^alert:host:service:(core|module):[^:]+:[0-9]+:' then substring(marker from '^alert:host:service:(?:core|module):[^:]+:([0-9]+):')
      when marker ~ '^alert:host:ci-runners-.+-[0-9]+:' then substring(marker from '^alert:host:ci-runners-.+-([0-9]+):')
      when marker !~ '^alert:host:' then substring(marker from '^alert:[^:]+:(.+)$')
    end as episode
  from filed
), adopted as (
  select distinct on (workspace_id, producer, cause) workspace_id, id, producer, cause, episode
  from parsed where producer is not null and cause is not null and episode is not null
  order by workspace_id, producer, cause, created_at desc
), markers as (
  insert into core.task_markers (workspace_id, marker, task_id)
  select workspace_id, 'incident:' || producer || '|' || cause, id from adopted
  union all
  select workspace_id, 'incident-of:' || producer, id from adopted
  on conflict do nothing
), receipts as (
  insert into core.effects (workspace_id, effect_key, work_item, kind, ref_id)
  select workspace_id, 'incident:' || producer || '|' || cause || '|' || episode, 'incident', 'incident', id::text from adopted
  on conflict do nothing
)
insert into core.effects (workspace_id, effect_key, work_item, kind, ref_id, result)
select workspace_id, 'incident-task:' || id::text, 'incident', 'incident', id::text,
       jsonb_build_object('producer', producer, 'cause', cause, 'episode', episode, 'facts', '{}'::jsonb)
from adopted
on conflict do nothing;
