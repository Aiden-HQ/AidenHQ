-- App Auditor is gone: one company's own tool, which no install connected.
drop table if exists auditor;
-- `at_seq`: the row's `seq` as its verdict left it, so any later change shows as a different one. Every `seq` here is handed out under one lock.
alter table findings add column at_seq bigint;
update findings set at_seq = seq where verdict is not null and changed_at <= verdict_at;
-- The task that sees a confirmed finding fixed: the fleet's one for its target, or the owner's; null once it is resolved. `fix_change` is what it asks for.
alter table findings add column fix text check (fix in ('fleet', 'owner')), add column fix_change text;
create index findings_fix on findings (target, fix) where fix is not null;
-- A fix task whose findings changed and that has not been told yet: committed with the change, gone once the task carries `rev`.
create table follow_ups (
  target text not null,
  whose text not null check (whose in ('fleet', 'owner')),
  rev bigserial,
  news text,
  primary key (target, whose)
);
-- Findings confirmed before fix tasks were filed in code get theirs now: each target is owed once. The change is named by its package, so hundreds of findings read as a few changes.
update findings set fix = 'fleet', fix_change = left(case when coalesce(fixed_version, '') = '' then 'Find a release that fixes ' || package || ' ' || version else 'Update ' || package || ' to ' || fixed_version end, 1000)
 where present and verdict = 'confirmed' and out_of_scope_reason is null;
insert into follow_ups (target, whose) select distinct target, 'fleet' from findings where fix is not null;
-- One row while the tasks filed before this still have to close (src/switchover.ts); `upto` is the last follow-up owed here. A new install has none.
create table switchover (upto bigint);
insert into switchover select (select max(rev) from follow_ups) where exists (select 1 from findings);
