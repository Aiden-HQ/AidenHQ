-- Phase 8 (E8-1): a write the cutover imported from a legacy record belongs to its legacy task and agent, but no attempt of
-- the new core made it. Its origin says so (`kind: import`), as a system, owner or module write's does.
alter table core.writes drop constraint writes_origin, add constraint writes_origin check (coalesce(
  (origin is null and attempt_id is not null and task_id is not null and agent_id is not null)
  or (origin->>'kind' in ('system', 'owner', 'module') and attempt_id is null and task_id is null and agent_id is null)
  or (origin->>'kind' = 'import' and attempt_id is null and task_id is not null and agent_id is not null), false));
