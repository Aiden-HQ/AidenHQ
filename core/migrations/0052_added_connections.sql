-- Connections the owner added from the Board (an MCP server or an HTTP API). The kernel serves them as one module
-- whose manifest is built from these rows; their status, tools and grants are the ordinary connection rows.
-- A revision is never reused, not even after a removal, so a stale page can't edit a connection re-added under its name.
create sequence core.added_connection_revisions;
create table core.added_connections (
  workspace_id uuid not null references core.workspaces,
  name text not null check (name ~ '^[a-z][a-z0-9_]{1,30}$'),
  def jsonb not null,
  revision bigint not null default nextval('core.added_connection_revisions'),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, name)
);
