-- When positions (after_position, through_position] first became readable to every reader: one row per router
-- checkpoint advance. An event's availability is max(append time, the reached_at covering its position); rows go
-- with the event log once their positions are pruned.
create table core.event_reach (
  workspace_id uuid not null references core.workspaces(id) on delete cascade,
  after_position bigint not null,
  through_position bigint not null,
  reached_at timestamptz not null,
  primary key (workspace_id, through_position),
  check (after_position >= 0 and through_position > after_position)
);
