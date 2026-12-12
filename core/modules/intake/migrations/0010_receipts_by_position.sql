-- The SDK's delivery helpers (`deliverBatch`, `deliverEach`) keep one receipt per `<handler>|<position>` in `deliveries (position, effects, at)`,
-- and the effects carry their event's position. An event delivery returns no call any more: a receipt that still holds one hands its clear to the work pass.
insert into label_clears (source, connection, thread_id, account)
select d.position, x->>'connection', x->'args'->>'thread_id', x->'args'->>'account'
from deliveries d, jsonb_array_elements(d.effects) x
where d.handler = 'on_task' and x->>'kind' = 'call' and x->'args'->>'thread_id' is not null
on conflict (source, thread_id) do nothing;
update deliveries d set effects = coalesce((
  select jsonb_agg(x || jsonb_build_object('position', d.position) order by i)
  from jsonb_array_elements(d.effects) with ordinality as e(x, i)
  where x->>'kind' <> 'call'), '[]'::jsonb);
alter table deliveries drop constraint deliveries_pkey;
update deliveries set position = handler || '|' || position;
alter table deliveries drop column handler;
alter table deliveries add primary key (position);
