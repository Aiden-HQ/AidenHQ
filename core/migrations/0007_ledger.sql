-- One row per model call try: a reservation counts at its held amount until it settles, then at its settled cost.
create view core.ledger as
  select workspace_id, id, attempt_id, step, try, status, day, model, generation_id, at,
         case when status = 'reserved' then reserved_usd else cost_usd end as usd
  from core.spend;
grant select on core.ledger to aidenhq_app;
