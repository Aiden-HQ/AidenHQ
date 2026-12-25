-- A source's doorbell (`sources.wake`) counts here: a pass that read the live feed before the latest wake reads it again, or
-- ends due at once, so an update queued while it ran never waits for the scope's cadence.
alter table core.source_scopes add column wakes bigint not null default 0;

comment on column core.source_scopes.wakes is 'How many times the source''s doorbell asked for a live read; a pass compares it with what it saw before reading.';
