-- What a work pass read before it ran out of its call's room, kept for the continuation (src/room.ts `resumable`): a PR's diff
-- pages, a thread lookup's pages and a queued run's check-spec pieces, one table keyed by what each read is. It replaces
-- diff_cache, thread_cache and spec_cache, no longer written: their rows (an hour old at most) are cleared here and the tables drop in a later release.
create table pass_cache (
  key text primary key,
  value jsonb not null,
  at timestamptz not null default now()
);
create index pass_cache_at on pass_cache (at);
delete from diff_cache;
delete from thread_cache;
delete from spec_cache;
