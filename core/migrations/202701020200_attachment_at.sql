alter table core.attachments add column at timestamptz;
-- Known arrivals take their attachment.added event's time; an unknown one (older than the event log) is dated at the
-- upgrade, never before the contexts that predate it. The log is read once: no index finds an event by its attachment.
update core.attachments a set at = l.at
  from (select workspace_id, body->>'attachment' as attachment, max(at) as at from events.log where kind = 'attachment.added' group by 1, 2) l
  where l.workspace_id = a.workspace_id and l.attachment = a.id::text;
update core.attachments set at = now() where at is null;
alter table core.attachments alter column at set default now();
alter table core.attachments alter column at set not null;
