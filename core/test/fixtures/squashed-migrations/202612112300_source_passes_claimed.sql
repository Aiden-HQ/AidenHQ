-- Every source pass is now a scheduler claim (`live_until`), never an engine run. A scope an engine run still holds is given
-- back (its next pass resumes from the committed cursor and state), and the engine's source runs end: no handler runs them now.
update core.source_scopes set live_run = null where live_run is not null and live_until is null;

select absurd.cancel_task('runs', task_id) from absurd.t_runs where task_name = 'source' and state not in ('completed', 'failed', 'cancelled');
