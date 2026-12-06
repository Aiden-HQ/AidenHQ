-- The effects each delivered event owed, kept with its position, so a batch delivered again returns what it returned before.
create table deliveries (
  position text primary key,
  effects jsonb not null
);
