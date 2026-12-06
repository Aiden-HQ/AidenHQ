-- A test-only migration (AIDENHQ_MIGRATIONS_EXTRA): the upgrade-mid-run proof applies it between the old kernel and the new one.
create table public.upgrade_probe (id int primary key);
grant all on public.upgrade_probe to aidenhq_app;
