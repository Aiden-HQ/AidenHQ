-- What the event path leaves the work pass (src/subscriber.ts `owe`, `handOver`): an event delivery files no call.
-- A head's status owed: a pending state (a retarget or a re-judged author clears the tier) and/or its verdict written again
-- (the head's verdict may have changed). Written by the pass, in `seq` order, when the PR comes due.
create table owed_status (
  repo text not null,
  number integer not null,
  head text not null,
  pending text,
  verdict boolean not null default false,
  seq bigserial,
  primary key (repo, number, head)
);
-- Calls an earlier version's event deliveries stored in `deliveries` (and so replayed from the event path): sent once by the pass.
create table owed_calls (id bigserial primary key, effect jsonb not null);
