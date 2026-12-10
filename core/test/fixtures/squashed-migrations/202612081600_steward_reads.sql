-- The settler's review log (legacy `coach_record`'s comments on its review-log task): one row per finished review of one agent,
-- once per agent per run. `coach_due` reads it to pick who is due; an inconclusive review starts a cooldown and does not count.
create table core.agent_reviews (
  workspace_id uuid not null references core.workspaces,
  agent_id uuid not null,
  attempt_id text not null,
  by_agent uuid not null,
  outcome text not null check (outcome in ('reviewed', 'inconclusive')),
  findings int not null check (findings >= 0),
  filed text[] not null default '{}' check (cardinality(filed) <= 20),
  window_from timestamptz,
  window_to timestamptz,
  note text check (char_length(note) <= 300),
  at timestamptz not null default now(),
  primary key (workspace_id, attempt_id, agent_id),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id),
  foreign key (workspace_id, by_agent) references core.agents (workspace_id, id)
);
create index agent_reviews_agent on core.agent_reviews (workspace_id, agent_id, at desc);

-- When the settler last rechecked each of the owner's open tasks (legacy `owner_rechecked`): kept off the task, so a check
-- never counts as a touch, and the next recheck takes the least recently checked first.
create table core.owner_rechecks (
  workspace_id uuid not null references core.workspaces,
  task_id uuid not null,
  checked_at timestamptz not null,
  primary key (workspace_id, task_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id) on delete cascade
);
