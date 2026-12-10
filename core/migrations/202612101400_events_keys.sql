-- The event log's one dedupe moves to `events.keys`: a durable receipt per announcement, kept apart from the log so it outlives
-- the log's 14-day retention (30 days, floored by owed recovery debt once that exists). Seeded from every retained row in the
-- same transaction that drops the log's own uniqueness, so there is never a moment with two dedupes or none.
create table events.keys (
  workspace_id uuid not null references core.workspaces(id),
  source text not null,
  source_id text not null,
  at timestamptz not null default now(),
  primary key (workspace_id, source, source_id)
);
-- Retention deletes by age within a workspace.
create index keys_at on events.keys (workspace_id, at);
grant select, insert, delete on events.keys to aidenhq_app;

insert into events.keys (workspace_id, source, source_id, at) select workspace_id, source, source_id, at from events.log on conflict do nothing;

-- A re-announcement after the receipt is pruned (an explicit replay older than its retention) appends the same source id again.
alter table events.log drop constraint log_workspace_id_source_source_id_key;
-- The lookups by source id (an event's position, a notice's brake, the router's originals) keep their index.
create index log_source_id on events.log (workspace_id, source, source_id);
