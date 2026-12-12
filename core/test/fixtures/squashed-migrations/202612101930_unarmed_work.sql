-- Work that stays open with nothing armed is reported once per episode (the task's newest work item, key `failed:<item>`), and the
-- owner hears once when a task of theirs first blocks agent work (`owner-wait:<task>`). A check is requested in the transaction
-- that could have left a task unarmed (a run's end, a dependency's close) and drained right after commit.
create table core.unarmed_checks (
  workspace_id uuid not null references core.workspaces(id),
  task_id uuid not null,
  primary key (workspace_id, task_id)
);
grant select, insert, update, delete on core.unarmed_checks to aidenhq_app;

-- An upgrade reports nothing: every open agent task whose newest work item finished already has its episode claimed (`seeded`: no
-- report was made, so no list shows it as one).
insert into core.effects (workspace_id, effect_key, work_item, kind, result)
select t.workspace_id, 'failed:' || li.id, li.id, 'episode', '{"to": "seeded"}'::jsonb
from core.tasks t
join lateral (select i.id, i.state from core.work_items i where i.workspace_id = t.workspace_id and i.agent_id = t.assignee_agent_id and i.task_id = t.id
              order by i.ended_at desc nulls first, i.id desc limit 1) li on li.state = 'done'
where t.status = 'open' and t.assignee_agent_id is not null
on conflict do nothing;

-- Every owner task that already blocks agent work is already told about: no push on upgrade.
insert into core.effects (workspace_id, effect_key, work_item, kind)
select t.workspace_id, 'owner-wait:' || t.id, '', 'owner_wait'
from core.tasks t
where t.assignee_user_id is not null and t.status in ('open', 'waiting_owner')
  and (exists (select 1 from core.task_blockers b where b.workspace_id = t.workspace_id and b.blocker_id = t.id)
    or exists (select 1 from core.tasks p where p.workspace_id = t.workspace_id and p.id = t.parent_id and p.assignee_agent_id is not null and p.status in ('open', 'waiting_owner')))
on conflict do nothing;

-- The six "check in on open work" routines are gone from their modules' declarations; their stored schedules go with them.
delete from core.schedules
where regexp_replace(key, '#[0-9]+$', '') in ('chief-of-staff.chief-of-staff-check-in', 'agent-builder.architect-check-in', 'apps-platform.app-maintainer-check-in',
  'design.ui-designer-check-in', 'maintainer.maintainer-check-in', 'server-manager.server-manager-check-in');
