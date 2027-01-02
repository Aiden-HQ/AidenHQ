-- What only releases before the core-2026.12.30 stop used (#4756). Every install passes through that stop, which reads none of it.

-- The legacy cutover's working tables and its report.
drop schema cutover cascade;

-- Repository image prebuilds are gone (202612131100). A build's row still left becomes a finished check's, as which it is treated
-- already: its folder is purged and retention deletes it. `core.repo_images` stays for that stop, which removes the images it
-- names; a later release drops it.
update core.sandboxes set kind = 'check' where kind = 'build';
alter table core.sandboxes
  drop constraint sandboxes_kind_check,
  add constraint sandboxes_kind_check check (kind in ('session', 'check', 'claude')),
  drop column image,
  drop column code_result;
drop table core.sandbox_inputs;

-- Task search's hashes from before the model left them; `task_search_stale` reads both.
alter table core.task_search drop column embed_hash, drop column content_hash;

-- A scope's coverage replaced both (`covered_to`, `owed_from`).
alter table core.source_scopes drop column polled_at, drop column repaired_from;

-- No code reads this setting and no installer asks for it.
delete from core.settings where key = 'instance_name';

-- Flow's churn counts are the github module's. Its history is copied there before the kernel's table goes, except for a PR whose
-- added lines the module has counted itself (its rows are then the current ones). An install whose github module was never on has
-- nowhere to copy to, and keeps a table that holds rows.
do $$
begin
  if to_regclass('mod_github.churn_counts') is not null then
    insert into mod_github.churn_counts (key, kind, pr, by_pr, lines, days, merged_at)
      select key, kind, pr, by_pr, lines, days, merged_at from core.flow_churn f
      where not exists (select 1 from mod_github.churn_counts n where n.pr = f.pr and n.kind = 'added')
      on conflict (key) do nothing;
    drop table core.flow_churn;
  elsif not exists (select 1 from core.flow_churn) then
    drop table core.flow_churn;
  end if;
end $$;
