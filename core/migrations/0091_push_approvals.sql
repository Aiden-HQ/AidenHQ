-- A push device is also a paired device (`core.devices`): its key, held by the phone's worker, is what an Approve or
-- Reject tap on a notification decides as. A device enrolled before keys has none and gets notifications without buttons.
alter table core.push_subscriptions add column device_id uuid;
alter table core.push_subscriptions add foreign key (workspace_id, device_id) references core.devices (workspace_id, id);

-- Removing a push device (the Board's Remove, or a push service's 404/410) or giving it a new key revokes the old key in
-- the same statement, so a removed phone's tap is refused whichever path removed it.
create function core.revoke_push_device() returns trigger language plpgsql as $$
begin
  update core.devices set revoked_at = now() where workspace_id = old.workspace_id and id = old.device_id and revoked_at is null;
  return null;
end $$;
create trigger push_device_removed after delete on core.push_subscriptions
  for each row when (old.device_id is not null) execute function core.revoke_push_device();
create trigger push_device_rekeyed after update of device_id on core.push_subscriptions
  for each row when (old.device_id is not null and old.device_id is distinct from new.device_id) execute function core.revoke_push_device();

-- The pending decision a kernel-composed notice announces; a channel that can (the phone) offers Approve and Reject on it.
-- Retention deletes old decisions; their notices stay, announcing nothing.
alter table core.notices add column decision_id uuid;
alter table core.notices add foreign key (workspace_id, decision_id) references core.decisions (workspace_id, id) on delete set null (decision_id);
-- A tap reads its decision's notices.
create index notices_decision on core.notices (workspace_id, decision_id) where decision_id is not null;
-- And the other way: a device revoked elsewhere (its account disabled, or revoked on the Board) stops getting pushes.
create function core.forget_revoked_push_device() returns trigger language plpgsql as $$
begin
  delete from core.push_subscriptions where workspace_id = new.workspace_id and device_id = new.id;
  return null;
end $$;
create trigger push_device_revoked after update of revoked_at on core.devices
  for each row when (old.revoked_at is null and new.revoked_at is not null) execute function core.forget_revoked_push_device();
