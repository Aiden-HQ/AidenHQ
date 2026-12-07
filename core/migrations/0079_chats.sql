-- A chat is a task that names the agent it is with (`chat_agent`): an agent can have many. `agents.chat_task` stays the
-- one chat channels land in. A settled chat (`settled_at`) is out of the active list until something happens on it. A side
-- chat (`aside_of`) is a chat about one task, with the chief of staff, one per task; it never wakes the task's own agent.
alter table core.tasks
  add column chat_agent uuid,
  add column aside_of uuid,
  add column settled_at timestamptz,
  add foreign key (workspace_id, chat_agent) references core.agents (workspace_id, id),
  add foreign key (workspace_id, aside_of) references core.tasks (workspace_id, id),
  add check (settled_at is null or chat_agent is not null),
  add check (aside_of is null or chat_agent is not null);
create unique index tasks_one_aside on core.tasks (workspace_id, aside_of) where aside_of is not null;
create index tasks_chats on core.tasks (workspace_id, chat_agent, updated_at desc) where chat_agent is not null;

update core.tasks t set chat_agent = a.id from core.agents a where a.workspace_id = t.workspace_id and a.chat_task = t.id;
