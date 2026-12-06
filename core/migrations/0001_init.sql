create schema core;
create schema events;

create table core.workspaces (
  id uuid primary key,
  created_at timestamptz not null default now()
);
