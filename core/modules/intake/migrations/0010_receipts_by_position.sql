-- The SDK's delivery helpers (`deliverBatch`, `deliverEach`) keep one receipt per `<handler>|<position>` in `deliveries (position, effects, at)`,
-- and the effects carry their event's position. An event delivery returns no call any more: a receipt of `on_task` that still holds one drops it.
update deliveries d set effects = coalesce((
  select jsonb_agg(x || jsonb_build_object('position', d.position) order by i)
  from jsonb_array_elements(d.effects) with ordinality as e(x, i)
  where d.handler <> 'on_task' or x->>'kind' <> 'call'), '[]'::jsonb);
alter table deliveries drop constraint deliveries_pkey;
update deliveries set position = handler || '|' || position;
alter table deliveries drop column handler;
alter table deliveries add primary key (position);
