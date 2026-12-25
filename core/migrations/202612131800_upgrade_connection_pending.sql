-- A connection broken on this release's previous pass, kept so a kernel restart between passes still owes its confirmation.
alter table core.upgrade_baseline add column pending jsonb;
