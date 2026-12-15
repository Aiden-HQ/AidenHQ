-- Each delivered event's effects, written with the rows it changes: a retried batch returns them again, never re-claims
-- rows already handed off or backs off a publication past its task filings.
create table deliveries (
  position text primary key,
  effects jsonb not null,
  at timestamptz not null default now()
);
create index deliveries_at on deliveries (at);
