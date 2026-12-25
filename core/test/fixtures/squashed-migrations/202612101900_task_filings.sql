-- A filing is a marker row with its filer (C4). The row that carries `filer` is a filing key: the module that filed the task
-- under it (`role` 'owner', which may close it) or one that attached its evidence to another's task (`role` 'evidence').
-- A row without a filer is a plain finding marker (a conversation, an issue), which never dedupes and grants nothing.
alter table core.task_markers add column filer text;
alter table core.task_markers add column role text check (role in ('owner', 'evidence'));
alter table core.task_markers add column evidence jsonb;
alter table core.task_markers add constraint task_markers_filing check ((filer is null) = (role is null));
create index task_markers_filing on core.task_markers (workspace_id, marker) where filer is not null;
create index task_markers_counterparty on core.task_markers (workspace_id, (evidence->'counterparty'->>'address')) where filer is not null and evidence->'counterparty'->>'address' is not null;

-- Carry-forward, once per install, before any writer reads filings: every association the modules kept on their own becomes
-- a filing row on its task, open and closed tasks alike, promoted only where the task's provenance shows the module (or its
-- agent) filed it. A fresh install (no module schemas yet) has nothing to carry.
do $carry$
declare
  readable boolean;
begin
  -- Security: a `finding-group:` marker on a task its own subscriber filed is that filing's key.
  update core.task_markers m set filer = 'security', role = 'owner'
  where m.filer is null and m.marker like 'finding-group:%'
    and exists (select 1 from core.effects fx join core.inputs fi on fi.workspace_id = fx.workspace_id and fi.task_id = m.task_id and fi.key = fx.effect_key
                where fx.workspace_id = m.workspace_id and fx.kind = 'create_task' and fx.ref_id = m.task_id::text and fi.body->>'kind' = 'subscriber' and fi.body->>'module' = 'security');

  -- Meetings: a `meeting:<meeting>:<action key>` marker on a task its agent or its own subscriber filed.
  update core.task_markers m set filer = 'meetings', role = 'owner'
  from core.tasks t
  where m.filer is null and m.marker like 'meeting:%' and t.workspace_id = m.workspace_id and t.id = m.task_id
    and ((t.created_by->>'kind' = 'agent' and exists (select 1 from core.agents a where a.workspace_id = t.workspace_id and a.id::text = t.created_by->>'agent' and a.key = 'meetings'))
      or exists (select 1 from core.effects fx join core.inputs fi on fi.workspace_id = fx.workspace_id and fi.task_id = t.id and fi.key = fx.effect_key
                 where fx.workspace_id = t.workspace_id and fx.kind = 'create_task' and fx.ref_id = t.id::text and fi.body->>'kind' = 'subscriber' and fi.body->>'module' = 'meetings'));

  if to_regclass('mod_meetings.actions_filed') is not null then
    select has_table_privilege(current_user, 'mod_meetings.actions_filed', 'select') into readable;
    if not readable then raise exception 'task filings carry-forward: % cannot read mod_meetings.actions_filed', current_user; end if;
    -- An action the store recorded as filed (by task id, or by number for older rows) is a filing even when the task lost its marker.
    execute $q$
      insert into core.task_markers (workspace_id, marker, task_id, filer, role)
      select s.workspace_id, 'meeting:' || f.meeting_id || ':' || f.key, t.id, 'meetings', 'owner'
      from mod_meetings.actions_filed f
      join core.module_schemas s on s.module = 'meetings' and s.schema = 'mod_meetings'
      join core.tasks t on t.workspace_id = s.workspace_id
        and (t.id::text = f.task or (f.task ~ '^[0-9]+$' and t.number = f.task::bigint))
      on conflict (workspace_id, marker, task_id) do update set filer = 'meetings', role = 'owner'
        where core.task_markers.filer is null
    $q$;
  end if;

  if to_regclass('mod_intake.markers') is not null then
    select has_table_privilege(current_user, 'mod_intake.markers', 'select') into readable;
    if not readable then raise exception 'task filings carry-forward: % cannot read mod_intake.markers', current_user; end if;
    execute $q$
      with ws as (select workspace_id from core.module_schemas where module = 'intake' and schema = 'mod_intake'),
      linked as (
        select ws.workspace_id, m.conv, m.key, m.author, m.account, m.name, m.open, t.id as task_id, t.created_by
        from mod_intake.markers m cross join ws
        join mod_intake.tasks mt on mt.number = m.task
        join core.tasks t on t.workspace_id = ws.workspace_id and t.id = mt.id
      ),
      -- The conversation marker every association is found by.
      conv_markers as (
        insert into core.task_markers (workspace_id, marker, task_id)
        select workspace_id, 'source:' || conv, task_id from linked
        on conflict do nothing
      ),
      -- A route Intake's rules decided: the decided item's own filing marker, on the task its conversation recorded.
      routes as (
        select l.workspace_id, l.task_id, i.hint->>'marker' as marker, l.key, l.author, l.account, l.name, l.conv
        from mod_intake.items i
        join linked l on l.conv = i.hint->'convs'->>0
        where i.id like 'route:%' and i.state = 'decided' and i.hint->>'action' = 'route'
          and exists (select 1 from core.task_markers cm where cm.workspace_id = l.workspace_id and cm.task_id = l.task_id and cm.marker = i.hint->>'marker')
          and ((l.created_by->>'kind' = 'system' and exists (select 1 from core.inputs fi where fi.workspace_id = l.workspace_id and fi.task_id = l.task_id and fi.body->>'kind' = 'subscriber' and fi.body->>'module' = 'intake'))
            or (l.created_by->>'kind' = 'agent' and exists (select 1 from core.agents a where a.workspace_id = l.workspace_id and a.id::text = l.created_by->>'agent' and a.key = 'inbox-agent')))
      )
      insert into core.task_markers (workspace_id, marker, task_id, filer, role, evidence)
      select workspace_id, 'intake:route:' || substr(encode(sha256(convert_to(marker, 'UTF8')), 'hex'), 1, 32), task_id, 'intake', 'owner',
             jsonb_strip_nulls(jsonb_build_object('conv', conv, 'key', key, 'author', author, 'account', account, 'name', name))
      from routes
      on conflict do nothing
    $q$;
    -- A judged task the agent filed for a conversation: its sender and account (reassignment learning, the Gmail label-clear).
    execute $q$
      insert into core.task_markers (workspace_id, marker, task_id, filer, role, evidence)
      select s.workspace_id, 'intake:conv:' || substr(encode(sha256(convert_to(m.conv, 'UTF8')), 'hex'), 1, 32), t.id, 'intake', 'owner',
             jsonb_strip_nulls(jsonb_build_object('conv', m.conv, 'key', m.key, 'author', m.author, 'account', m.account, 'name', m.name))
      from mod_intake.markers m
      join core.module_schemas s on s.module = 'intake' and s.schema = 'mod_intake'
      join mod_intake.tasks mt on mt.number = m.task
      join core.tasks t on t.workspace_id = s.workspace_id and t.id = mt.id
      where (t.created_by->>'kind' = 'system' and exists (select 1 from core.inputs fi where fi.workspace_id = t.workspace_id and fi.task_id = t.id and fi.body->>'kind' = 'subscriber' and fi.body->>'module' = 'intake'))
         or (t.created_by->>'kind' = 'agent' and exists (select 1 from core.agents a where a.workspace_id = t.workspace_id and a.id::text = t.created_by->>'agent' and a.key = 'inbox-agent'))
      on conflict do nothing
    $q$;
    -- A teammate task a rule routed (one per conversation): its legacy marker on a task Intake's own subscriber filed.
    execute $q$
      insert into core.task_markers (workspace_id, marker, task_id, filer, role)
      select cm.workspace_id, 'intake:route:' || substr(encode(sha256(convert_to(r.marker, 'UTF8')), 'hex'), 1, 32), cm.task_id, 'intake', 'owner'
      from mod_intake.routed r
      join core.module_schemas s on s.module = 'intake' and s.schema = 'mod_intake'
      join core.task_markers cm on cm.workspace_id = s.workspace_id and cm.marker = r.marker and cm.filer is null
      where exists (select 1 from core.effects fx join core.inputs fi on fi.workspace_id = fx.workspace_id and fi.task_id = cm.task_id and fi.key = fx.effect_key
                    where fx.workspace_id = cm.workspace_id and fx.kind = 'create_task' and fx.ref_id = cm.task_id::text and fi.body->>'kind' = 'subscriber' and fi.body->>'module' = 'intake')
      on conflict do nothing
    $q$;
  end if;
end
$carry$;
