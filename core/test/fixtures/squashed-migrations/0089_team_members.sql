-- Team members (the `teams` setting): a member is an agent copied from its team's template agent, whose key this holds.
-- The template stays the team's address: work given to it goes to a member (work/teams.ts).
alter table core.agents add column template text;
create index agents_template on core.agents (workspace_id, template) where template is not null;
