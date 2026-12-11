-- The retention pass (manifest `retention`) finds expired receipts by this column.
create index deliveries_at on deliveries (at);
