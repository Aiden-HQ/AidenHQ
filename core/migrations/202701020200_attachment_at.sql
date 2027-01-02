alter table core.attachments add column at timestamptz;
-- Known arrivals take their attachment.added event's time; an unknown one (older than the event log) is dated at the
-- upgrade, never before the contexts that predate it.
update core.attachments a set at = coalesce(
  (select max(l.at) from events.log l where l.workspace_id = a.workspace_id and l.kind = 'attachment.added' and l.body->>'attachment' = a.id::text),
  now()
);
alter table core.attachments alter column at set default now();
alter table core.attachments alter column at set not null;
