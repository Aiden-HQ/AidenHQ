-- Events the event path records for the work pass: the event path does database work only. One row per delivered event position
-- (dedupe), claimed with a short lease by one work pass and deleted once settled.
create table inbox (
  position text primary key,
  handler text not null,
  event jsonb not null,
  at timestamptz not null default now(),
  claim text,
  claim_until timestamptz,
  fails integer not null default 0
);
create index inbox_due on inbox (claim_until, at);
