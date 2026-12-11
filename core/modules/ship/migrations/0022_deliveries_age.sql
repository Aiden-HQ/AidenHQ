-- Rows of deliveries age out (manifest `retention`): the column the kernel's hourly pass reads. Rows already here count from now.
alter table deliveries add column at timestamptz not null default now();
create index deliveries_at on deliveries (at);
