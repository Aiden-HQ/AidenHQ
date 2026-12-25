-- The Fleet Steward's log was filed under an older marker: its tasks get the current one too, so one lookup finds them.
insert into core.task_markers (workspace_id, marker, task_id)
  select workspace_id, 'fleet-steward:log', task_id from core.task_markers where marker in ('source:fleet-issues-log', 'fleet-issues-log')
  on conflict do nothing;
