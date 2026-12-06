-- Phase 4 routing and subscribers: the account a summons reached (its settle run calls the source as that account), and
-- what module subscribers and event routines need on their subscription rows.

alter table core.summon_claims add column account text not null default '';

-- One row per module handler and per event routine, so enabling a module or reloading a routine updates its own row.
-- `paused`: a third-party routine delivers nothing until its install resumes it (it then starts at the head).
-- `schedule_id`: a routine with schedules batches its events to the schedule's next slot. `tools`: a recipe's scope.
alter table core.subscriptions
  add column routine text,
  add column paused boolean not null default false,
  add column schedule_id uuid,
  add column tools text[],
  add constraint subscriptions_schedule foreign key (workspace_id, schedule_id) references core.schedules (workspace_id, id) on delete set null (schedule_id);
create unique index subscriptions_module_handler on core.subscriptions (workspace_id, module, handler) where owner_kind = 'module';
create unique index subscriptions_routine on core.subscriptions (workspace_id, routine) where routine is not null;

-- A claim's attached positions are searched when a release asks whether another claim still holds an event.
create index summon_claims_events on core.summon_claims using gin (events) where state in ('pending', 'filed');
create index summon_releases_original on core.summon_releases (workspace_id, original_position);
