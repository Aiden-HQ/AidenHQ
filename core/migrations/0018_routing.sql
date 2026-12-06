-- Phase 4 routing and subscribers: the account a summons reached (its settle run calls the source as that account), and
-- what module subscribers and event routines need on their subscription rows.

alter table core.summon_claims add column account text not null default '';

-- One row per module handler and per event routine, so enabling a module or reloading a routine updates its own row.
-- `schedule_id`: an event routine's schedule row, the one authority on whether it may run (paused, agent enabled, needs)
-- and when (a cron slot batches its events), and its template holds a recipe's scope; the subscription goes with it. An
-- event routine's standing task (`task_id`) is filed by the consumer at its first event, and again after it closes.
-- `history`: the routine opted to read what is retained, so it keeps that backlog until it first runs.
alter table core.subscriptions
  add column routine text,
  add column schedule_id uuid,
  add column history boolean not null default false,
  add constraint subscriptions_schedule foreign key (workspace_id, schedule_id) references core.schedules (workspace_id, id) on delete cascade;
create unique index subscriptions_module_handler on core.subscriptions (workspace_id, module, handler) where owner_kind = 'module';
create unique index subscriptions_routine on core.subscriptions (workspace_id, routine) where routine is not null;

-- A claim's attached positions are searched when a release asks whether another claim still holds an event.
create index summon_claims_events on core.summon_claims using gin (events) where state in ('pending', 'filed');
create index summon_releases_original on core.summon_releases (workspace_id, original_position);
