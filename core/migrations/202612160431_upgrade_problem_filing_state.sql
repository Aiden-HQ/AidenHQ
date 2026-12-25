-- Durable fallback state: a held notice re-emitted after a drop needs a new key, a problem that entered retry needs a live
-- check before its later fallback, and a delivered filing keeps its digest so it can be recognized after the event log prunes.
alter table core.upgrade_problems
  add column notice_revision integer not null default 0,
  add column retry_seen boolean not null default false,
  add column filing_digest text,
  add column filed boolean not null default false;
