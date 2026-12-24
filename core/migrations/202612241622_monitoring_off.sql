-- Monitoring is off unless its owner switched it on: an install that only had it through the old default turns it off, once. The switch
-- is the newest revision of `module:monitoring` (every Board or agent change records one), made by someone, not the kernel.
update core.modules m set enabled = false
 where m.name = 'monitoring' and m.tier = 'official' and m.enabled
   and not coalesce((
     select (c.after->>'on')::boolean and r.by->>'kind' <> 'system'
       from core.revision_changes c join core.revisions r on r.workspace_id = c.workspace_id and r.id = c.revision_id
      where c.workspace_id = m.workspace_id and c.subject_key = 'module:monitoring' order by c.rev desc limit 1), false);
