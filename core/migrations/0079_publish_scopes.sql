-- Every `publish_scope` holder tool a module has declared, and every agent ever granted one, kept after the module stops or
-- is refused (its seeded grants then go): work those agents created or hold stays scoped (security fixes publish only where
-- allowed) even while the module that declared the rule is off.
create table core.publish_scopes (
  workspace_id uuid not null references core.workspaces,
  module text not null,
  holder_tool text not null,
  primary key (workspace_id, module, holder_tool)
);
create table core.publish_scope_holders (
  workspace_id uuid not null references core.workspaces,
  holder_tool text not null,
  agent_id uuid not null,
  primary key (workspace_id, holder_tool, agent_id)
);
