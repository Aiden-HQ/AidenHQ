-- What a round needs beyond the fixes: who wrote the PR (assigned on a hold), where its head lives (a fork Ship may push to
-- only where its author allows), the status note last posted, why and since when a PR is held, a stacked PR moved onto the
-- default branch, and when it was last rounded.
alter table adoptions
  add column author text,
  add column head_repo text,
  add column can_modify boolean not null default false,
  add column said text,
  add column held_kind text check (held_kind in ('cap', 'stall', 'fork')),
  add column retargeted boolean not null default false,
  add column rounded_at timestamptz;

-- A fix task that ended: one asked at a head that is still the PR's head ended with nothing pushed.
alter table fixes add column ended boolean not null default false;

-- The code-made writes asked at most once per head: a retarget, a branch update, a re-run, a title fix.
create table asks (
  repo text not null,
  number integer not null,
  head text not null,
  kind text not null check (kind in ('retarget', 'update', 'rerun', 'title')),
  at timestamptz not null default now(),
  primary key (repo, number, head, kind)
);

-- The daily duties (quiet PRs, the branch sweep): when each last ran.
create table duties (
  name text primary key,
  at timestamptz not null
);
