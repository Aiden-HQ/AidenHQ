-- Whether the module declares the connection an optional extra (`optional: true`): the owner is never asked to connect it,
-- and one that was connected and stopped is the fleet's to repair (fleet_status `lost_connections`).
alter table core.connections add column optional boolean not null default false;
