-- When a remembered fact ends: when a task closes (done or cancelled) or at an instant; neither set, it never ends.
-- A fact past its end is no longer memory (src/memory's live read); it is not forgotten, so it can be noted again.
-- Facts noted before this carry neither and never end.
alter table core.memory
  add column ends_at timestamptz,
  add column ends_task uuid,
  add check (ends_at is null or ends_task is null),
  add foreign key (workspace_id, ends_task) references core.tasks (workspace_id, id);
