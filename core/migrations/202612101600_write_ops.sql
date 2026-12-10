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
  foreign key (workspace_id, write_id) references core.writes (workspace_id, id) on delete cascade,
  primary key (workspace_id, step_key),
  unique (workspace_id, item, epoch, digest, ordinal)
);
create index write_ops_item on core.write_ops (workspace_id, item, digest, ordinal);
grant select, insert, delete on core.write_ops to aidenhq_app;
