-- The waits' delivery rows take the SDK's table name, so `deliverBatch` keeps them.
alter table wait_deliveries rename to deliveries;
alter index wait_deliveries_pkey rename to deliveries_pkey;
alter index wait_deliveries_at rename to deliveries_at;
