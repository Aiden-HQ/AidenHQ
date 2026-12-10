-- The liveness signal beside `core.engine_runs`, on its own view so agent admission (which reads only `holds_slot`) never
-- joins Absurd's attempt table. A run parked on a timer (`sleeping`) is alive, and so is one still queued (`pending`): the
-- engine's claim loop picks a claimable run up, however far behind a busy queue leaves it. A running run is alive only
-- while its claim lease holds — a lease that lapsed belongs to a process that stopped heartbeating. A missing attempt row
-- is gone too.
create or replace view core.engine_run_liveness as
  select t.task_id::text as run,
         coalesce(
           r.run_id is not null and (
             r.state in ('pending', 'sleeping')
             or (r.state = 'running' and r.claim_expires_at is not null and r.claim_expires_at > absurd.current_time())
           ),
           false
         ) as alive
  from absurd.t_runs t
  left join absurd.r_runs r on r.run_id = t.last_attempt_run;
grant select on core.engine_run_liveness to aidenhq_app;
