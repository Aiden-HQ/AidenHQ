alter table core.writes add column visibility text check (visibility in ('workspace', 'external', 'person'));

-- Open writes were recorded without a snapshot; classify them from the tool row they were sent under.
update core.writes w set visibility = t.visibility
  from core.tools t
 where t.workspace_id = w.workspace_id and t.connection = w.connection and t.tool = w.tool
   and w.state in ('intent', 'awaiting_decision', 'sending', 'unknown');
