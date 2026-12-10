-- The reopen record (plan p7, "Rollback rule"): a kernel opens its writers only once the row for its own release exists.
-- `aidenhq open --release <r>` (the updater, as the owner role) inserts it; the kernel (the app role) only reads it.
create table core_meta.reopened (
  release text primary key,
  at timestamptz not null default now()
);
grant usage on schema core_meta to aidenhq_app;
grant select on core_meta.reopened to aidenhq_app;
