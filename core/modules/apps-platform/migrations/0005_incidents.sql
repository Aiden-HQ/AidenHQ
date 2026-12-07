-- An app's open incident, one at a time per app: a deploy that never answered healthy (`deploy_failed`, `rollback_failed`) or an app
-- that stopped answering after it was running (`unhealthy`, `exited`, found by the periodic health tick). A later outage of an app
-- with an incident open joins it instead of opening another, and a healthy deploy closes it.
create table incidents (
  id bigint generated always as identity primary key,
  app text not null,
  kind text not null,
  detail text not null,
  -- Whether the event that wakes the app-incident routine was appended: one interrupted between the row and the event is published by the next look.
  published boolean not null default false,
  opened_at timestamptz not null default now(),
  closed_at timestamptz
);
create unique index incidents_one_open on incidents (app) where closed_at is null;

-- The calls a health tick owed, kept by the tick event's position: a retried delivery gets the same calls in the same order, so the kernel's keys
-- (by position and place in the list) still mean the same call even when some already ran.
create table health_effects (
  position text primary key,
  effects jsonb not null,
  at timestamptz not null default now()
);

-- What the health tick last saw of an app's container (its generation and restart count): a liveness-only app (no health URL) that is
-- restarted between two looks is crash-looping, which its `running` state alone never shows.
create table health_seen (
  app text primary key,
  gen integer not null,
  restarts integer not null
);
