-- One page of a PR's diff at one head and base, as the work pass read it: a pass that runs out of its call's room resumes
-- from the pages already read instead of reading them again, so a large or slow PR's head is still classified across passes.
create table diff_cache (
  repo text not null,
  number integer not null,
  head text not null,
  base text not null,
  kind text not null check (kind in ('files', 'patch')),
  page integer not null,
  answer jsonb not null,
  at timestamptz not null default now(),
  primary key (repo, number, head, base, kind, page)
);
create index diff_cache_at on diff_cache (at);
