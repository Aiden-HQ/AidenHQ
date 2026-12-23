-- The owner's summons in a DM with somebody else (no entry point: it came in by their own account) opens a chat of its own now,
-- not the agent's channel chat. A claim already filed on the channel chat closes, so the next summons there opens that chat, and
-- a run on the channel chat no longer answers into somebody else's DM.
update core.summon_claims c set state = 'closed'
from core.agents g
where g.workspace_id = c.workspace_id and g.id = c.agent_id and g.chat_task = c.task_id
  and c.state = 'filed' and split_part(c.conversation, '|', 4) = '' and split_part(c.conversation, '|', 5) = '';
