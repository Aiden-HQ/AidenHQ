alter table core.attachments add column at timestamptz;
update core.attachments a set at = t.created_at from core.tasks t where t.workspace_id = a.workspace_id and t.id = a.task_id;
alter table core.attachments alter column at set default now();
alter table core.attachments alter column at set not null;
