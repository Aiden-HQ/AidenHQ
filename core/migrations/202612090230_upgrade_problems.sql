-- Problems the kernel's own check found after an update (src/lifecycle/problems.ts): one row per fingerprint per scope (a
-- release, or `cutover` for the import report's), so each is told once however often the check runs or the log is pruned.
-- `position`: its `upgrade.problem` event, after which a filer's delivered outcome is looked for. `told`: the owner was given
-- the report link because no filer delivered it.
create table core.upgrade_problems (
  workspace_id uuid not null references core.workspaces,
  scope text not null,
  fingerprint text not null,
  body jsonb not null,
  at timestamptz not null default now(),
  position bigint,
  told boolean not null default false,
  primary key (workspace_id, scope, fingerprint)
);

-- The connections connected the last time the check ran (`connected`, refreshed each pass), and, once a new release runs, the
-- set the release before left (`before`): what "broke across the update" is measured against, with no event history needed.
create table core.upgrade_baseline (
  workspace_id uuid primary key references core.workspaces,
  release text not null,
  connected text[] not null,
  before text[] not null default '{}',
  at timestamptz not null default now()
);
