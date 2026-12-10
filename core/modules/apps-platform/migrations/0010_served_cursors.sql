-- The highest seq source_new has returned to each agent for a view and filter (filter_key '' = unfiltered). source_ack
-- refuses a cursor above it, so an ack can cover only rows the caller was actually served.
create table served_cursors (
  agent text not null,
  view text not null,
  filter_key text not null default '',
  seq bigint not null,
  updated_at timestamptz not null default now(),
  primary key (agent, view, filter_key)
);
