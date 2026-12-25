-- A write is one operation of a work item: the item, the call's own digest and its place among that item's identical calls in one
-- generation of the caller (a box's launch). The same operation made again in a later generation (a recovered or relaunched box
-- re-issues a call whose reply was lost, under a new step key) is the same write, so it is never sent twice.
create table core.write_ops (
  workspace_id uuid not null references core.workspaces(id),
  item text not null,
  epoch text not null,
  digest text not null,   -- of the call as the caller made it (connection, tool, arguments), not of the prepared request
  ordinal int not null,
  step_key text not null,
  prepared text not null,   -- the digest of the request this step prepared (a replay's may differ from its write's)
  write_id uuid not null,
  legacy boolean not null default false,   -- carried from a write recorded before this table: its prepared digest is the only identity it has
  foreign key (workspace_id, write_id) references core.writes (workspace_id, id) on delete cascade,
  primary key (workspace_id, step_key),
  unique (workspace_id, item, epoch, digest, ordinal)
);
create index write_ops_item on core.write_ops (workspace_id, item, digest, ordinal);
create index write_ops_legacy_item on core.write_ops (workspace_id, item, prepared, ordinal) where legacy;

-- A live write from before this table keeps its prepared request's digest, the only stable identity it has: the caller's raw
-- call was not stored. A reappearance after the upgrade may reuse it, never send beside it; a match that is not unique is refused.
insert into core.write_ops (workspace_id, item, epoch, digest, ordinal, step_key, prepared, write_id, legacy)
select w.workspace_id, a.work_item, 'pre-upgrade', w.digest,
       row_number() over (partition by w.workspace_id, a.work_item, w.digest order by w.created_at, w.id),
       w.effect_key, w.digest, w.id, true
from core.writes w
join core.attempts a on a.workspace_id = w.workspace_id and a.id = w.attempt_id
join core.work_items wi on wi.workspace_id = a.workspace_id and wi.id = a.work_item and wi.state = 'open'
where w.state in ('intent', 'awaiting_decision', 'sending', 'delivered', 'unknown')
on conflict (workspace_id, step_key) do nothing;

grant select, insert, delete on core.write_ops to aidenhq_app;
