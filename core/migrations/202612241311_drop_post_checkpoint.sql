-- What only code before the core-2026.12.12.5 stop used (#4756). Every install passes through that stop, and no release since
-- reads any of it.

-- The legacy cutover's working tables; its report's last reader went after core-2026.12.12.4.
drop schema cutover cascade;

-- Repository image prebuilds are gone (202612131100). A build's row still left becomes a finished check's, which it is treated as
-- already: the reconciler purges its folder and retention deletes it. `core.repo_images` stays: the reconciler still works through it.
update core.sandboxes set kind = 'check' where kind = 'build';
alter table core.sandboxes drop constraint sandboxes_kind_check;
alter table core.sandboxes add constraint sandboxes_kind_check check (kind in ('session', 'check', 'claude'));
alter table core.sandboxes drop column image;

-- Flow's churn counts are the github module's. Its history is copied there before the kernel's table goes, except for a PR whose
-- added lines the module has counted itself (its rows are then the current ones); an install whose github module was never on since has nowhere to copy to, and keeps a table that
-- holds rows.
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
