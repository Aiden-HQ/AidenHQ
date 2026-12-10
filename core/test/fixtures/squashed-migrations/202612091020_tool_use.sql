-- Each agent's tool calls per UTC day, whichever way they came (listed directly or through `core__tool_call`): the ranking
-- that picks a run's direct tools reads the 30 days before the run's day. Retention drops rows past that window.
create table core.tool_use (
  workspace_id uuid not null references core.workspaces,
  agent_id uuid not null,
  connection text not null,
  tool text not null,
  day date not null,
  calls int not null check (calls > 0),
  primary key (workspace_id, agent_id, connection, tool, day),
  foreign key (workspace_id, agent_id) references core.agents (workspace_id, id) on delete cascade
);
create index tool_use_day on core.tool_use (workspace_id, day);
