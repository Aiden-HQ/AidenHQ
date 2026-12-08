-- `task_get` lists a task's markers: the lookup starts from the task, not the marker.
create index task_markers_task on core.task_markers (workspace_id, task_id);
