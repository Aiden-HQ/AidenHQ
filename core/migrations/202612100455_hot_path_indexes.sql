-- The reads on the hot paths that had no index:
-- The spend total the limits reconcile with (`src/policy/meter.ts`): the month's settled rows, read from the index alone.
create index spend_at on core.spend (at) include (status, cost_usd);
-- `core.engine_runs` and `core.engine_run_liveness` name a run as `task_id::text`, so every join on a run id scanned the queue.
create index t_runs_run on absurd.t_runs ((task_id::text));
-- A task's attempts: the task's spend cap, the team router's never-ran check, search's final answer.
create index attempts_task on core.attempts (workspace_id, task_id);
-- A reservation's live sandbox (what a running envelope holds).
create index sandboxes_envelope on core.sandboxes (workspace_id, envelope) where envelope is not null;
-- A reservation's try count and an envelope or keyed reservation already held, all by effect key.
create index spend_effect on core.spend (workspace_id, effect_key);
-- Search's rebuild of a task's document.
create index comments_task on core.comments (workspace_id, task_id);
create index writes_task on core.writes (workspace_id, task_id) where task_id is not null;
-- The source scheduler's sweep for runs that ended without releasing their scope.
create index source_scopes_live on core.source_scopes (live_run) where live_run is not null;
