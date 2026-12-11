-- Rows of wait_deliveries age out (manifest `retention`): the column the kernel's hourly pass reads. Rows already here count from now.
alter table wait_deliveries add column at timestamptz not null default now();
create index wait_deliveries_at on wait_deliveries (at);
