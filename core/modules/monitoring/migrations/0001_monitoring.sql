-- The alerts the module has already turned into a task, so an alert that Alertmanager repeats, or a batch the kernel
-- delivers twice, files exactly one task. The marker `alert:<fingerprint>:<starts_at>` on the task is the same key.
create table filed (
  alert text primary key,
  critical boolean not null,
  at timestamptz not null default now()
);
