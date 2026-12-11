-- What a work pass read before it ran out of its call's room, kept for the continuation (src/room.ts `resumable`): a PR's diff
-- pages, a thread lookup's pages and a queued run's check-spec pieces, one table keyed by what each read is. It replaces
-- diff_cache, thread_cache and spec_cache, which hold nothing past an hour and are no longer written.
create table pass_cache (
  key text primary key,
  value jsonb not null,
  at timestamptz not null default now()
);
create index pass_cache_at on pass_cache (at);
