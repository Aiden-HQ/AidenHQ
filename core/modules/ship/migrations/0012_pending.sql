-- Events whose handling reads GitHub (a PR opening: whether a fleet task opened it; a hand-off: the member's access and the PR's
-- fork; a fix task's start: whether its PR is still open), and every later event of the same PR, kept in log order for the work
-- pass (src/subscriber.ts `work`, on the tick or Ship's own `ship.due`): the event path itself never reads.
create table pending (
  position text not null,
  repo text not null,
  number integer not null,
  -- `event`: a change-feed event, handled as it would have been; `started`: a fix task's run started (body { task }).
  kind text not null,
  body jsonb not null,
  ready_at timestamptz not null default now(),
  tries integer not null default 0,
  primary key (position, repo, number)
);
create index pending_pr on pending (repo, number);
