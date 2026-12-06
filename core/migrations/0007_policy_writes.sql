-- One row per model call try: a reservation counts at its held amount until it settles, then at its settled cost.
create view core.ledger as
  select workspace_id, id, attempt_id, step, try, status, day, model, generation_id, at,
         case when status = 'reserved' then reserved_usd else cost_usd end as usd
  from core.spend;
grant select on core.ledger to aidenhq_app;

-- A write with no attempt (an allow-listed system receipt, or an owner's own action) has no attempt, task or agent.
alter table core.writes
  alter column attempt_id drop not null,
  alter column task_id drop not null,
  alter column agent_id drop not null,
  add column account text,
  add column rendered jsonb,
  add column origin jsonb,
  add column claimed_by text,
  add constraint writes_origin check (coalesce(
    (origin is null and attempt_id is not null and task_id is not null and agent_id is not null)
    or (origin->>'kind' in ('system', 'owner') and attempt_id is null and task_id is null and agent_id is null), false));

alter table core.spend add constraint spend_amounts check (reserved_usd >= 0 and (cost_usd is null or cost_usd >= 0));
