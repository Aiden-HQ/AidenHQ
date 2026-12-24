-- A scope's live read keeps its own cadence while a history walk waits: when it last committed a live page, and the doorbell
-- count that read saw. Existing scopes start from what they already proved, so an upgrade wakes no one.
alter table core.source_scopes add column if not exists live_at timestamptz;
alter table core.source_scopes add column if not exists live_wakes integer not null default 0;
alter table core.source_scopes add column if not exists history_retry_at timestamptz;

update core.source_scopes set live_at = covered_to where live_at is null and covered_to is not null;
update core.source_scopes set live_wakes = wakes where live_wakes = 0 and wakes > 0;

comment on column core.source_scopes.live_at is 'When the scope last committed a live page, for live cadence while a history walk waits.';
comment on column core.source_scopes.live_wakes is 'The doorbell count the last live read saw; a higher wakes asks for a live read.';
comment on column core.source_scopes.history_retry_at is 'When a baseline history walk next runs after yielding, so live keeps its cadence meanwhile.';
