-- Ship's conflict repair (src/repair.ts): one row per PR head and hand-off generation. `phase`: check (its `ship-repair`
-- check runs), apply (its merge commit was asked of the code host), noop (the head merged the base cleanly at `base`), done
-- (its outcome went to the Engineer or held the PR). `attempt` 2 is the one retry of a run that didn't finish.
create table repairs (
  repo text not null,
  number integer not null,
  head text not null,
  generation integer not null,
  attempt integer not null default 1 check (attempt in (1, 2)),
  check_id text not null,
  hash text not null,
  base text not null,
  base_ref text not null,
  plan jsonb not null,
  phase text not null check (phase in ('check', 'apply', 'noop', 'done')),
  started_at timestamptz not null default now(),
  primary key (repo, number, head, generation)
);
