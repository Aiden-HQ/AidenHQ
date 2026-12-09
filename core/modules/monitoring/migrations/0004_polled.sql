-- The moment of the last completed Alertmanager poll: a longer gap (the source or Alertmanager was down) restarts the absence clock.
create table polled (
  id smallint primary key check (id = 1),
  at timestamptz not null
);
insert into polled (id, at) values (1, now());
