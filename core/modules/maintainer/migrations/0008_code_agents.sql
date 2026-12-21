-- The agents that took code work, so a fix filed to a former one stays in flight when the core setting `code_agent` changes.
-- `engineer` is the historical default: an install that never changed the setting has only it.
create table code_agents (agent text primary key, since timestamptz not null default now());
insert into code_agents (agent) values ('engineer');
