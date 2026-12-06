-- The one engine queue, unpartitioned; the scheduler's hourly pass runs cleanup. The app role operates the queue (the
-- engine's functions run as the caller) but never its DDL: partition upkeep runs on an owner store.
select absurd.create_queue('runs');
select absurd.set_queue_policy('runs', '{"cleanup_ttl": "14 days"}'::jsonb);

grant usage on schema absurd to aidenhq_app;
grant select on absurd.queues to aidenhq_app;
grant select, insert, update, delete on absurd.t_runs, absurd.r_runs, absurd.c_runs, absurd.e_runs, absurd.w_runs to aidenhq_app;
