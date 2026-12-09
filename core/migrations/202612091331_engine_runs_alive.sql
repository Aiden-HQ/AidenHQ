-- The engine's one read surface over Absurd's run table: `alive` is the liveness signal the source sweep uses. A run parked
-- on a timer is alive; a running run is alive while its claim lease holds; a pending run is alive while it is still just
-- queued (one engine lease), not when a dead process left it behind.
create or replace view core.engine_runs as
  select t.task_id::text as run,
         t.state in ('pending', 'running') as holds_slot,
         case when t.state in ('completed', 'failed', 'cancelled') then t.state end as outcome,
         coalesce(
           r.run_id is not null and (
             r.state = 'sleeping'
             or (r.state = 'running' and r.claim_expires_at is not null and r.claim_expires_at > absurd.current_time())
             or (r.state = 'pending' and r.available_at > absurd.current_time() - interval '2 minutes')
           ),
           false
         ) as alive
  from absurd.t_runs t
  left join absurd.r_runs r on r.run_id = t.last_attempt_run;
grant select on core.engine_runs to aidenhq_app;
