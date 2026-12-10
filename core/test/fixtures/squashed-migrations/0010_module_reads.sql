-- What the agent loop reads from module declarations before phase 3a's loader writes them. Each statement uses IF NOT
-- EXISTS with the same definition phase 3a uses, so either may merge first.

-- A module's prompt sections. `applies` holds its `when` and `unless` selectors (loop's `PromptApplies`); `first` renders
-- it before the agent's handbook, the rest after it.
create table if not exists core.module_prompts (
  workspace_id uuid not null references core.workspaces,
  module text not null,
  id text not null,
  text text not null,
  rev text not null,
  applies jsonb not null default '{}',
  first boolean not null default false,
  primary key (workspace_id, module, id)
);

-- A recipe's tools (`<connection>.<tool>`, core tools as `core.<tool>`): its task's own, and on an input that carries a
-- recipe's work onto an existing task. A work item is offered the intersection of its task's and its inputs' non-null
-- lists; null narrows nothing.
alter table core.tasks add column if not exists tools text[];
alter table core.inputs add column if not exists tools text[];
