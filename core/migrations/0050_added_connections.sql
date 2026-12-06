-- Connections the owner added from the Board (an MCP server or an HTTP API). The kernel serves them as one module
-- whose manifest is built from these rows; their status, tools and grants are the ordinary connection rows.
create table core.added_connections (
  workspace_id uuid not null references core.workspaces,
  name text not null check (name ~ '^[a-z][a-z0-9_]{1,30}$'),
  def jsonb not null,
  revision integer not null default 1,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, name)
);
