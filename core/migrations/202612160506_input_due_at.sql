-- When an input is due: scheduled event routines batch events to their next slot, while a retry reruns an earlier
-- snapshot after a backoff. A later-due event keeps its own slot instead of being swept into the retry.
-- Unacked input from before this migration keeps its pending row's due time, as it had before.
alter table core.inputs add column due_at timestamp with time zone not null default now();
update core.inputs i set due_at = p.due_at
  from core.pending p
 where p.workspace_id = i.workspace_id and p.agent_id = i.agent_id and p.task_id = i.task_id
   and i.revision > p.acked;
