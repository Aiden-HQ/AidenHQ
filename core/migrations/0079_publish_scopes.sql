-- Every `publish_scope` holder tool a module has declared, kept after the module stops or is refused: work that tool's holders
-- created or hold stays scoped (security fixes publish only where allowed) even while the module that declared it is off.
create table core.publish_scopes (
  workspace_id uuid not null,
  module text not null,
  holder_tool text not null,
  primary key (workspace_id, module, holder_tool)
);
