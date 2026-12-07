-- What reached the bot, for the setup page's hints when pairing stalls: when each kind of thing last did, and the socket's state.
-- Times and a state only, never a message or a code. One row.
create table pair_watch (
  only_row boolean primary key default true check (only_row),
  event_at timestamptz,
  dm_at timestamptz,
  refused_at timestamptz,
  socket_up boolean not null default false,
  socket_problem text
);
insert into pair_watch (only_row) values (true);
