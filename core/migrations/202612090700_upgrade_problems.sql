-- Problems the kernel's own check found after an update (src/lifecycle/problems.ts): one row per fingerprint per scope (a
-- release, or `cutover` for the import report's), so each is told once however often the check runs or the log is pruned.
-- `told`: the owner was given the report link because no filer delivered it.
create table core.upgrade_problems (
  workspace_id uuid not null references core.workspaces,
  scope text not null,
  fingerprint text not null,
  body jsonb not null,
  at timestamptz not null default now(),
  told boolean not null default false,
  primary key (workspace_id, scope, fingerprint)
);
