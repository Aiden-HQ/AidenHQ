-- Core events handled once, by position: a redelivered batch returns the effects the first one owed (src/builds.ts).
create table deliveries (
  position text primary key,
  effects jsonb not null,
  at timestamptz not null default now()
);
create index deliveries_at on deliveries (at);
