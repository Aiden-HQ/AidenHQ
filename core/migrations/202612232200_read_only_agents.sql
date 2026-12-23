-- An agent whose manifest says `read_only`: a grant of a tool that is not a read counts for nothing, whoever gave it.
alter table core.agents add column read_only boolean not null default false;
-- One owner message makes one new agent, however its calls race.
create unique index writes_agent_new on core.writes (workspace_id, (args ->> 'asked')) where connection = 'code' and tool = 'agent_new' and state not in ('failed', 'refused', 'cancelled');
