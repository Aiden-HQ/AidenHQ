-- Query statistics for diagnosis: the server preloads the library (the updater's compose), the extension exposes the view.
create extension if not exists pg_stat_statements;

-- A context row keeps only what a run reads back (its prefix and time); the rendered input is rebuilt from the item.
alter table core.contexts drop column tail;

-- Wake to start: an attempt records when the newest input it answers arrived (a comment, a fired wake or reminder).
alter table core.attempts add column woke_at timestamptz;
update core.attempts a set woke_at = (
  select max(n.at) from core.work_items wi join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id
    and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev
  where wi.workspace_id = a.workspace_id and wi.id = a.work_item);

-- Every read of an attempt's calls (its first call, retention's "has spend" check) goes by attempt.
create index spend_attempt on core.spend (workspace_id, attempt_id) where attempt_id is not null;

-- Wake overhead per attempt: input -> start -> first model call. Read with a time filter on input_at.
drop view core.wake_overhead;
create view core.wake_overhead as
  select a.workspace_id, a.id as attempt_id, a.woke_at as input_at, a.started_at, s.first_call_at,
         (extract(epoch from a.started_at - a.woke_at) * 1000)::bigint as start_ms,
         (extract(epoch from s.first_call_at - a.woke_at) * 1000)::bigint as ms
  from core.attempts a
  -- A model call's own row: never a box's spend envelope (reserved before the box starts) or a plan's after-the-fact cost row.
  left join lateral (
    select min(sp.at) as first_call_at from core.spend sp
    where sp.workspace_id = a.workspace_id and sp.attempt_id = a.id
      and not (sp.parent_id is null and sp.component is not distinct from 'sandbox' and sp.effect_key not like '%:call')
      and sp.effect_key not like '%:plan'
  ) s on true
  where a.woke_at is not null;
grant select on core.wake_overhead to aidenhq_app;
