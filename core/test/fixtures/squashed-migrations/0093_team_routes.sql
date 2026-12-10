-- Where the router placed a task (work/teams.ts): only a task given to a team's address is here, never one assigned straight to
-- a member, so a never-started task a busy member holds can move to a free one (work/rebalance.ts). A task that ran keeps its member.
-- `blocked`: no member could take it, so it stays parked on the address (`member` is the address) and a comment wakes nobody
-- until it is assigned again. `checked`: when the rebalance last scored it, so one pass never starves the rest.
create table core.team_routes (
  workspace_id uuid not null references core.workspaces,
  task_id uuid not null,
  member uuid not null,
  blocked boolean not null default false,
  at timestamptz not null default now(),
  checked timestamptz,
  primary key (workspace_id, task_id),
  foreign key (workspace_id, task_id) references core.tasks (workspace_id, id),
  foreign key (workspace_id, member) references core.agents (workspace_id, id)
);
create index team_routes_member on core.team_routes (workspace_id, member);
