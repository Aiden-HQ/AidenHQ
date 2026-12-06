-- The effects each delivered event owed, kept with the event's position: a batch the kernel delivers again (a crash
-- before its checkpoint) returns exactly what it returned before, so a claimed alert never loses its task.
create table deliveries (
  position text primary key,
  effects jsonb not null
);
