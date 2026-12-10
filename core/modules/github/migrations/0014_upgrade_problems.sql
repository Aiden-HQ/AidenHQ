-- A problem the kernel's check found after an update (`upgrade.problem`), owed as a product bug. The event handler records it
-- (database work only) and the work pass files it as the module's own `github_product_issue` call. `sent` is the work pass's
-- position that returned the call: the same batch run again returns it again (the same key). A row stays a few days, so the
-- same event delivered again is not owed again.
create table upgrade_problems (
  position text primary key,
  fingerprint text not null,
  args jsonb not null,
  sent text,
  at timestamptz not null default now()
);
