-- The engine's one read surface over Absurd's run table, so no module outside the engine names Absurd's tables or state
-- words: `holds_slot` while a run is spawned and not yet started, or running (a run parked on a wait or timer holds none);
-- `outcome` once it ended.
create view core.engine_runs as
  select task_id::text as run,
         state in ('pending', 'running') as holds_slot,
         case when state in ('completed', 'failed', 'cancelled') then state end as outcome
  from absurd.t_runs;
grant select on core.engine_runs to aidenhq_app;
