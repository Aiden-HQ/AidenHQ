-- Pull request previews (legacy apps-mcp previews.ts): an app's open PR running at its head as `<app>-pr-<n>`, on the launcher
-- like any app but never one of core.apps. The kernel runs and routes each; the apps platform says which should run. `secrets`
-- holds the random placeholders the preview gets for its parent's declared secrets (never a real value).
create table core.app_previews (
  workspace_id uuid not null references core.workspaces,
  name text not null check (name ~ '^[a-z][a-z0-9-]*-pr-[1-9][0-9]*$' and length(name) <= 40),
  app text not null,
  pr integer not null check (pr > 0),
  sha text not null check (sha ~ '^[0-9a-f]{40}$'),
  state text not null check (state in ('deploying', 'healthy', 'failed', 'removing')),
  reason text,
  gen integer not null default 0,
  address text,
  secrets jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (workspace_id, name),
  unique (workspace_id, app, pr)
);
