-- The marketplaces the owner saved (settings subject `marketplace`): where third-party modules are browsed and
-- installed from, pinned at a commit, and whose head's advisories.json the library reads.
create table core.marketplaces (
  workspace_id uuid not null references core.workspaces,
  name text not null check (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  url text not null check (url ~ '^https://' and char_length(url) <= 300),
  sha text not null check (sha ~ '^[0-9a-f]{40}$'),
  primary key (workspace_id, name)
);
