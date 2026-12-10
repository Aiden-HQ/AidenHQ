-- What `core.spend` has settled, per workspace in 15-minute UTC bins, so the spend limits read a month as a few thousand bins instead of
-- every call's row under the install's spend lock. Every zone offset is a whole number of 15 minutes, so any owner's day and
-- month are whole bins and a timezone change still re-buckets past spend. A row counts once it leaves `reserved`, at its
-- cost (an `estimated` row was never priced, so nothing); an open reservation is still read row by row (`src/policy/spend.ts`).
create table core.spend_bins (
  workspace_id uuid not null references core.workspaces,
  at timestamptz not null,
  usd numeric not null,
  primary key (workspace_id, at)
);
-- The limits are install-wide: they read every workspace's bins of the month.
create index spend_bins_at on core.spend_bins (at);
grant select, insert, update on core.spend_bins to aidenhq_app;

create function core.spend_bin(t timestamptz) returns timestamptz language sql immutable as
  $$ select date_bin('15 minutes', t, timestamptz '2000-01-01 00:00:00+00') $$;

-- One upsert per statement, bins in order (two statements never lock the same bins in opposite orders), and none for a
-- change that moves no money (a reservation, a stamp), so a reservation under the spend lock never waits on a bin.
create function core.spend_bins_sync() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    insert into core.spend_bins as b (workspace_id, at, usd)
    select n.workspace_id, core.spend_bin(n.at), sum(n.cost_usd) from new_rows n where n.status in ('settled', 'interrupted') group by 1, 2 having sum(n.cost_usd) <> 0 order by 1, 2
    on conflict (workspace_id, at) do update set usd = b.usd + excluded.usd;
  elsif tg_op = 'UPDATE' then
    insert into core.spend_bins as b (workspace_id, at, usd)
    select ws, bin, sum(usd) from (
      select n.workspace_id as ws, core.spend_bin(n.at) as bin, n.cost_usd as usd from new_rows n where n.status in ('settled', 'interrupted')
      union all select o.workspace_id, core.spend_bin(o.at), -o.cost_usd from old_rows o where o.status in ('settled', 'interrupted')) d
    group by 1, 2 having sum(usd) <> 0 order by 1, 2
    on conflict (workspace_id, at) do update set usd = b.usd + excluded.usd;
  else
    insert into core.spend_bins as b (workspace_id, at, usd)
    select o.workspace_id, core.spend_bin(o.at), -sum(o.cost_usd) from old_rows o where o.status in ('settled', 'interrupted') group by 1, 2 having sum(o.cost_usd) <> 0 order by 1, 2
    on conflict (workspace_id, at) do update set usd = b.usd + excluded.usd;
  end if;
  return null;
end $$;

-- No write lands between the backfill and the triggers.
lock table core.spend in share row exclusive mode;
insert into core.spend_bins (workspace_id, at, usd)
select workspace_id, core.spend_bin(at), sum(cost_usd) from core.spend where status in ('settled', 'interrupted') group by 1, 2 having sum(cost_usd) <> 0;
create trigger spend_bins_insert after insert on core.spend referencing new table as new_rows for each statement execute function core.spend_bins_sync();
create trigger spend_bins_update after update on core.spend referencing old table as old_rows new table as new_rows for each statement execute function core.spend_bins_sync();
create trigger spend_bins_delete after delete on core.spend referencing old table as old_rows for each statement execute function core.spend_bins_sync();

-- The reads on the hot paths that had no index:
-- `core.engine_runs` and `core.engine_run_liveness` name a run as `task_id::text`, so every join on a run id scanned the queue.
create index t_runs_run on absurd.t_runs ((task_id::text));
-- A task's attempts: the task's spend cap, the team router's never-ran check, search's final answer.
create index attempts_task on core.attempts (workspace_id, task_id);
-- A reservation's live sandbox (what a running envelope holds).
create index sandboxes_envelope on core.sandboxes (workspace_id, envelope) where envelope is not null;
-- A reservation's try count and an envelope or keyed reservation already held, all by effect key.
create index spend_effect on core.spend (workspace_id, effect_key);
-- Search's rebuild of a task's document.
create index comments_task on core.comments (workspace_id, task_id);
create index writes_task on core.writes (workspace_id, task_id) where task_id is not null;
-- The source scheduler's sweep for runs that ended without releasing their scope.
create index source_scopes_live on core.source_scopes (live_run) where live_run is not null;
