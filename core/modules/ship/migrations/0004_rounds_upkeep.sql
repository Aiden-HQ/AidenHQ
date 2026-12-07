-- What a round needs beyond the fixes: who wrote the PR (assigned on a hold), where its head lives (a fork Ship may push to
-- only where its author allows), the status note last posted, why and since when a PR is held, a stacked PR moved onto the
-- default branch, when it was last rounded, and a regeneration it waits on.
alter table adoptions
  add column author text,
  add column head_repo text,
  add column can_modify boolean not null default false,
  add column said text,
  add column held_kind text check (held_kind in ('cap', 'stall', 'fork')),
  add column retargeted boolean not null default false,
  add column rounded_at timestamptz,
  -- When the current head was first seen, and whether the repo's regenerating workflow is owed a run on it (a head made
  -- by a conflict fix, on a repo whose generated paths a workflow makes again).
  add column head_at timestamptz not null default now(),
  add column regen boolean not null default false,
  -- How many times the merge was asked at the head in merge_asked: past a few, GitHub's answer is a person's to read.
  add column merge_asks integer not null default 0;

-- A fix task that ended: one asked at a head that is still the PR's head ended with nothing pushed.
alter table fixes add column ended boolean not null default false;

-- The code-made writes asked at a head: a retarget, a branch update, a re-run (of red runs, or of wedged jobs), a title fix.
create table asks (
  repo text not null,
  number integer not null,
  head text not null,
  kind text not null check (kind in ('retarget', 'update', 'rerun', 'unwedge', 'title')),
  at timestamptz not null default now(),
  -- A retarget or title edit not yet visible is asked again a few times, then the PR is held.
  tries integer not null default 1,
  -- GitHub took it (the call delivered): only a re-run of stuck jobs that happened starts the wait for a hold.
  landed boolean not null default false,
  primary key (repo, number, head, kind)
);

-- A quiet PR's reminder is bound to the head it was given at and names the date it closes (`close_by`: a later setting never
-- moves it); a close the duty asked for waits for the confirmed close for its closing words, and one that never landed sends
-- the reminder again.
alter table watched add column nudge_head text, add column closing_at timestamptz, add column close_by timestamptz;

-- The daily duties (quiet PRs, the branch sweep): when each last ran.
create table duties (
  name text primary key,
  at timestamptz not null
);
