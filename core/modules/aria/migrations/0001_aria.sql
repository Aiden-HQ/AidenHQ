-- Aria's own state in mod_aria: the proposal she saved from reading the owner's calendar, for the Aria page to show
-- (the legacy service's state.json). One row: a newer proposal replaces it.
create table suggestion (
  id boolean primary key default true check (id),
  body jsonb not null,
  at timestamptz not null default now()
);
