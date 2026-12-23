-- The owner's summons in a DM with somebody else (no entry point: it came in by their own account) opens a chat of its own now,
-- not the agent's channel chat. A claim already filed on the channel chat closes, so the next summons there opens that chat, and
-- a run on the channel chat no longer answers into somebody else's DM. A thread of that DM which already has its chat answered
-- for that claim: it gets a claim of its own first, so it keeps taking follow-ups and answering in its thread.
with old as (
  select c.* from core.summon_claims c
  join core.agents g on g.workspace_id = c.workspace_id and g.id = c.agent_id and g.chat_task = c.task_id
  where c.state = 'filed' and split_part(c.conversation, '|', 4) = '' and split_part(c.conversation, '|', 5) = ''
), threads as (
  insert into core.summon_claims (workspace_id, connection, conversation, message, agent_id, state, events, task_id, reacted_at, react_result, opened_at, account, kind, principal, policy_id)
  select o.workspace_id, o.connection, t.conversation, t.conversation_channel || ':' || t.conversation_thread, o.agent_id, 'filed', o.events, t.id, o.reacted_at, o.react_result, t.created_at, o.account, o.kind, o.principal, o.policy_id
  from old o join core.tasks t on t.workspace_id = o.workspace_id and t.chat_agent = o.agent_id and t.conversation_thread is not null
    and t.conversation = o.conversation || t.conversation_thread
  on conflict (workspace_id, connection, conversation, agent_id, (coalesce(principal, ''))) where state in ('pending', 'filed') do nothing
)
update core.summon_claims c set state = 'closed' from old o where c.workspace_id = o.workspace_id and c.id = o.id;
