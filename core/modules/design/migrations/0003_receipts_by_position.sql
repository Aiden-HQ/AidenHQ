-- The SDK's delivery helpers (`deliverBatch`) keep one receipt per `<handler>|<position>` in `deliveries (position, effects, at)`; the handler column folds into the key.
alter table deliveries drop constraint deliveries_pkey;
update deliveries set position = handler || '|' || position;
alter table deliveries drop column handler;
alter table deliveries add primary key (position);
