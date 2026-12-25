-- `pending.kind` only ever held 'event' and is no longer written; it is dropped in a later release.
alter table pending alter column kind set default 'event';
