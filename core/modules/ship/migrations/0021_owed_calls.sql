-- Calls an event delivery owes (the closing words of a quiet PR's watch, and any call effect a delivery stored before event
-- deliveries were database only). The event path records them here and returns none; the work pass sends them once
-- (src/subscriber.ts `handle`), deleting each row in the transaction that keeps the pass's effects.
create table owed_calls (
  position text not null,
  seq integer not null,
  effect jsonb not null,
  primary key (position, seq)
);
