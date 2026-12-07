-- The compose file's container settings a generation started with (environment, read-only root, tmpfs, command, user…), kept so a
-- restart or rollback runs it as it was. Null: none (a digest-pinned image, or a generation from before this column).
alter table deploys add column run jsonb;
