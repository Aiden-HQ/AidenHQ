-- A task that can only read (a module's `create_task` with `reads`): its runs use the read tools in `tools` and nothing else.
alter table core.tasks add column read_only boolean not null default false;
alter table core.tasks add constraint tasks_read_only_scope check (not read_only or tools is not null);
