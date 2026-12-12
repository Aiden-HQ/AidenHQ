-- Waits and records an earlier kernel left behind, settled here so no code has to drain them.

-- The agent's own "Confirm whether" self-tasks asked the owner what a module's proof settles. One nothing is owed to or waits on
-- (no live run, no unread input, no task blocked on it) ends, and the write is unlinked. Any other stays an ordinary task, unlinked
-- from the write and armed on its proof below, so the agent hears the outcome.
with confirm as (
  select t.workspace_id, t.id as task_id, w.id as write_id
    from core.writes w join core.tasks t on t.workspace_id = w.workspace_id and t.id = w.wait_task
   where w.state = 'unknown' and coalesce(w.origin->>'kind', '') <> 'import'
     and t.status in ('open', 'waiting_owner') and t.parent_id = w.task_id and t.title like 'Confirm whether %' and t.created_by->>'kind' = 'agent'
     and not exists (select 1 from core.task_blockers b where b.workspace_id = t.workspace_id and b.blocker_id = t.id)
     and not exists (select 1 from core.pending p where p.workspace_id = t.workspace_id and p.task_id = t.id and (p.live_run is not null or p.revision > p.acked))
), cancelled as (
  update core.tasks t set status = 'cancelled', waiting_on = null, updated_at = now(), closed_at = coalesce(t.closed_at, now())
    from confirm c where t.workspace_id = c.workspace_id and t.id = c.task_id
  returning t.workspace_id, t.id
), unlinked as (
  update core.writes w set wait_task = null from confirm c where w.workspace_id = c.workspace_id and w.id = c.write_id
), own_edges as (
  delete from core.task_blockers b using cancelled c where b.workspace_id = c.workspace_id and b.task_id = c.id
)
delete from core.wakes k using cancelled c where k.workspace_id = c.workspace_id and k.task_id = c.id and not k.chat;

-- A task waiting on a write's delivery with no run behind it opens again, with a notice; its write stays unknown, and a fact wait
-- makes the kernel prove it later and wake the task's agent (what `unproven` does for a live write). A run parked on a delivery
-- keeps its wait: ending it takes the engine.
with held as (
  select t.workspace_id, t.id, t.assignee_agent_id, t.waiting_on->>'write' as write_id
    from core.tasks t
   where t.status = 'waiting_owner' and t.waiting_on->>'kind' = 'delivery' and not (t.waiting_on ? 'run')
     for no key update
), opened as (
  update core.tasks t set status = 'open', waiting_on = null, updated_at = now()
    from held h where t.workspace_id = h.workspace_id and t.id = h.id
  returning t.workspace_id, t.id
), noted as (
  insert into core.comments (workspace_id, task_id, author, authority, body, kind)
  select o.workspace_id, o.id, '{"kind":"system"}'::jsonb, 'external',
         'This task waited for the owner to say whether a write was delivered. It is open again and nothing was sent again. If the write''s module can prove the outcome, the task runs again when it does.',
         'notice'
    from opened o
)
insert into core.fact_waits (workspace_id, task_id, source, key, label, agent_id)
select h.workspace_id, h.id, 'core:writes', 'write:' || w.id, left('delivery of ' || w.connection || '.' || w.tool, 200), h.assignee_agent_id
  from held h join core.writes w on w.workspace_id = h.workspace_id and w.id::text = h.write_id and w.state = 'unknown'
on conflict do nothing;

-- A confirm task left open waits on its write's proof like the tasks above, and the write no longer names it.
with linked as (
  select t.workspace_id, t.id as task_id, t.assignee_agent_id, w.id as write_id, w.connection, w.tool
    from core.writes w join core.tasks t on t.workspace_id = w.workspace_id and t.id = w.wait_task
   where w.state = 'unknown' and coalesce(w.origin->>'kind', '') <> 'import'
     and t.status in ('open', 'waiting_owner') and t.parent_id = w.task_id and t.title like 'Confirm whether %' and t.created_by->>'kind' = 'agent'
), armed as (
  insert into core.fact_waits (workspace_id, task_id, source, key, label, agent_id)
  select l.workspace_id, l.task_id, 'core:writes', 'write:' || l.write_id, left('delivery of ' || l.connection || '.' || l.tool, 200), l.assignee_agent_id from linked l
  on conflict do nothing
)
update core.writes w set wait_task = null from linked l where w.workspace_id = l.workspace_id and w.id = l.write_id;

-- A write recorded before the operation table was keyed by its prepared digest: the rows of ended work items go. A row of an item
-- still open keeps its place, since that item's box may yet be recovered and re-issue the call.
delete from core.write_ops o using core.work_items i
 where o.legacy and i.workspace_id = o.workspace_id and i.id = o.item and i.state <> 'open';
