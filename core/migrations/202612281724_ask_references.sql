-- Closing an ask checks the reverse references while holding its row lock; cover those lookups.
create index attempts_ask on core.attempts (workspace_id, ask_id, task_id) where ask_id is not null;
create index inputs_ask on core.inputs (workspace_id, ask_id, task_id) where ask_id is not null;
create index work_items_ask on core.work_items (workspace_id, ask_id, task_id) where ask_id is not null;
create index task_blockers_ask on core.task_blockers (workspace_id, ask_id, task_id) where ask_id is not null;
create index writes_ask on core.writes (workspace_id, ask_id, task_id) where ask_id is not null;
