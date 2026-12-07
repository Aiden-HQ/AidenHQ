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
  add check (aside_of is null or chat_agent is not null),
  -- A chat is held by the agent it names, so its messages reach that agent and the lists and the thread agree.
  add check (chat_agent is null or assignee_agent_id is not distinct from chat_agent);
create unique index tasks_one_aside on core.tasks (workspace_id, aside_of) where aside_of is not null;
create index tasks_chats on core.tasks (workspace_id, chat_agent, updated_at desc) where chat_agent is not null;

-- The chats the base listed by their marker (`chat:<agent key>`, a closed or handed-back chat), held by that agent.
update core.tasks t set chat_agent = a.id from core.task_markers m join core.agents a on a.workspace_id = m.workspace_id and m.marker = 'chat:' || a.key
  where t.workspace_id = m.workspace_id and t.id = m.task_id and t.chat_agent is null and t.assignee_agent_id = a.id;
-- A channel chat the owner has since reassigned is no longer that agent's chat: the next message makes a new one.
update core.tasks t set chat_agent = a.id from core.agents a where a.workspace_id = t.workspace_id and a.chat_task = t.id and t.assignee_agent_id = a.id;
update core.agents a set chat_task = null where a.chat_task is not null
  and not exists (select 1 from core.tasks t where t.workspace_id = a.workspace_id and t.id = a.chat_task and t.chat_agent = a.id);
