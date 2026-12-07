-- The effects each delivered `server_manager.due` event owed, kept with the event's position: a batch the kernel delivers
-- again returns exactly what it returned before, so a pass files its task once.
create table deliveries (
  position text primary key,
  effects jsonb not null
);
