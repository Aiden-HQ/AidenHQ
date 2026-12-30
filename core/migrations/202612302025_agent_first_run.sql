-- A first run outlives its attempts: retention deletes a work item's attempts after 62 days, so keep the earliest proof of a run on the agent.
-- Agents whose attempts were already pruned before this migration stay unknown (null) until their next run.
alter table core.agents add column first_run_at timestamp with time zone;

update core.agents a set first_run_at = f.at
from (select workspace_id, agent_id, min(started_at) as at from core.attempts group by workspace_id, agent_id) f
where a.workspace_id = f.workspace_id and a.id = f.agent_id;

comment on column core.agents.first_run_at is 'When one of the agent''s runs first started; kept after core.attempts is pruned.';
