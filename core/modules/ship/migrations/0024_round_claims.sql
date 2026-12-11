-- A PR's round claimed by the work pass before it starts, committed: a round the pass never finishes (its call ran out) leaves
-- the PR backing off here, so it never holds up the PRs after it. Its own transaction deletes the claim when the round lands.
create table if not exists round_claims (
  repo text not null,
  number integer not null,
  tries integer not null default 1,
  until timestamptz not null,
  primary key (repo, number)
);
