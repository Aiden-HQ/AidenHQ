-- A PR's thread page as a pass read it, keyed by the reply it looks for: a pass that runs out of room before the reply's
-- page resumes the lookup instead of reading the same pages again.
create table thread_cache (
  repo text not null,
  number integer not null,
  root integer not null,
  page integer not null,
  answer jsonb not null,
  at timestamptz not null default now(),
  primary key (repo, number, root, page)
);
create index thread_cache_at on thread_cache (at);

-- One piece of a queued run's check spec, read before its pass ran out of room: the continuation starts from what the
-- earlier pass read instead of reading it again.
create table spec_cache (
  run text not null,
  piece text not null,
  value jsonb not null,
  at timestamptz not null default now(),
  primary key (run, piece)
);
create index spec_cache_at on spec_cache (at);

-- The small setup files the open setup PR was filed with: a deepsec start hands them in from here, so it never waits on
-- the setup PR's live read.
alter table setups add column files jsonb;
