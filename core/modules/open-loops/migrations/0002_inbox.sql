-- Events the handlers record for the work pass (the event path does database work only): keyed by the event position and its
-- handler, claimed with a short lease, and deleted once the pass settled it. The deliveries table keeps what a delivery
-- returned, so a re-delivery replays its answer without queueing the event again.
create table inbox (
  position text not null,
  handler text not null,
  event jsonb not null,
  at timestamptz not null default now(),
  claim text,
  claim_until timestamptz,
  primary key (position, handler)
);
create index inbox_due on inbox (claim_until, at);

create table deliveries (
  position text primary key,
  effects jsonb not null,
  at timestamptz not null default now()
);
create index deliveries_at on deliveries (at);
