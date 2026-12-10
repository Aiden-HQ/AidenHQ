-- The module's retry clock. A `github.pr_state` snapshot marks a PR due when it drifted from what was last judged (its head,
-- target or reviews: a push, retarget, review or dismissal whose event was missed) or when its verdict is still pending or
-- in an outage; the `approval_carry.due` pass judges due PRs by their full binding and backs off one that stays in an outage
-- (5 minutes doubling to 6 hours, no attempt cap). `head`: the head it was marked at (a new head starts the backoff over);
-- `base_ref` and `reviews`: the snapshot's facts, kept in `seen` once judged.
create table due (
  repo text not null,
  number integer not null,
  head text not null,
  base_ref text not null,
  reviews text not null,
  tries integer not null default 0,
  -- false: a judge result the snapshot recovered is shown first (judged without starting another run), then the clock resumes.
  rerun boolean not null default true,
  next_at timestamptz not null default now(),
  primary key (repo, number)
);
create index due_next on due (next_at);

-- The snapshot facts a PR was last judged at.
create table seen (
  repo text not null,
  number integer not null,
  head text not null,
  base_ref text not null,
  reviews text not null,
  primary key (repo, number)
);
