-- The router's hold-back: an event it keeps failing on is withheld (route `withheld`, an open `withheld` disposition naming its
-- connection's queue), and later events of that connection wait in the same queue until a replay drains it. `duplicate` is a
-- same-ask copy that came in by another door: no reader takes it.
alter table core.event_routes drop constraint event_routes_route_check,
  add constraint event_routes_route_check check (route = any (array['deliver', 'held', 'pending', 'released', 'withheld', 'duplicate']));
alter table core.dispositions drop constraint dispositions_outcome_check,
  add constraint dispositions_outcome_check check (outcome = any (array['refused', 'held', 'released', 'echo', 'poison', 'window_expired', 'resynced', 'replayed', 'repaired', 'retired', 'too_large', 'invalid_item', 'withheld']));

-- Each copy a replay appended of a withheld event, in its queue (null: a withheld event that holds nothing else). An original
-- may have several copies over time (a copy that fails again is withheld itself); at most one per queue is unrouted at once.
-- `at`: when the original happened (a release copy's: its message's), what routing and readers take as the copy's time; the
-- copy's own log time is its append, so retention keeps it like any new event.
create table core.event_replays (
  workspace_id uuid not null references core.workspaces(id) on delete cascade,
  original_position bigint not null,
  copy_position bigint not null,
  queue text,
  at timestamptz not null,
  primary key (workspace_id, original_position, copy_position),
  unique (workspace_id, copy_position)
);
create index event_replays_queue on core.event_replays (workspace_id, queue);

-- The hold check: a connection's open withheld rows, oldest first.
create index dispositions_withheld on core.dispositions (workspace_id, (detail->>'queue'), position) where outcome = 'withheld' and resolved_at is null;
