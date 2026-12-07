-- Where the router placed a task (work/teams.ts): only a task given to a team's address is here, never one assigned straight to
-- a member, so a never-started task a busy member holds can move to a free one (work/rebalance.ts). A task that ran keeps its member.
create table core.team_routes (
  workspace_id uuid not null references core.workspaces,
  task_id uuid not null,
  member uuid not null,
  at timestamptz not null default now(),
  primary key (workspace_id, task_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, member) references core.agents (workspace_id, id)
);
create index team_routes_member on core.team_routes (workspace_id, member);
