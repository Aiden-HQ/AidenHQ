-- Retention scans and the cutover resume lookup stop reading whole tables; the engine's cleanup keeps pace with finished runs.

-- Retention's "finished work items past a date" scan (model outputs at 30 days, the rest of the record at 62).
create index work_items_ended on core.work_items (workspace_id, ended_at) where state in ('done', 'abandoned');

-- The resume body's lookup (cutover/resume.ts) reads the one imported write obligation of a task on every attempt: a seq scan of every obligation without this.
create index obligations_imported_task on cutover.obligations (workspace_id, task_id) where disposition = 'imported' and payload ? 'plan';

-- One hourly cleanup of 1,000 runs is 24,000 a day, below what the engine finishes; the limit is raised for installs still at the default.
select absurd.set_queue_policy('runs', jsonb_build_object('cleanup_limit', 10000))
 where exists (select 1 from absurd.queues where queue_name = 'runs' and cleanup_limit < 10000);
