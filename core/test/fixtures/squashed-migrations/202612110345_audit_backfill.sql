-- Past app role changes that name a board account become audit events too, with the time the change happened. Only the
-- retained window is copied: an older row would be pruned before it could be read. The insert is its own position run at the
-- head, and the cursor carries the row's original `at`, so the audit's newest-first order stays by time.
with to_add as (
  select l.workspace_id, l.id, l.app, l.subject, l.before, l.after, l.by, l.at, u.id as user_id,
         row_number() over (partition by l.workspace_id order by l.at, l.id) as n
    from core.app_access_log l
    join core.users u on u.workspace_id = l.workspace_id and lower(u.email) = lower(l.by)
   where l.at >= now() - interval '14 days'
     and not exists (
       select 1 from events.log e
        where e.workspace_id = l.workspace_id and e.source = 'audit' and e.source_id = 'app.role:backfill:' || l.id
     )
), ins as (
  insert into events.log (workspace_id, position, source, source_id, kind, actor, task_id, body, at)
  select a.workspace_id, h.position + a.n, 'audit', 'app.role:backfill:' || a.id, 'app.role',
         jsonb_build_object('kind', 'user', 'user', a.user_id),
         null,
         jsonb_build_object(
           'target', a.app,
           'detail', a.subject || ' ' || coalesce(a.before, '(none)') || ' → ' || coalesce(a.after, 'removed'),
           'subject', a.subject, 'before', a.before, 'after', a.after, 'backfilled', true
         ),
         a.at
    from to_add a join events.heads h on h.workspace_id = a.workspace_id
   on conflict (workspace_id, position) do nothing
  returning workspace_id, position
)
update events.heads h
   set position = greatest(h.position, (select max(i.position) from ins i where i.workspace_id = h.workspace_id))
 where h.workspace_id in (select workspace_id from ins);
