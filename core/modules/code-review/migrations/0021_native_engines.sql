-- Code review runs each vendor's own reviewer: repository audits are gone, and their runs and findings go with them; a PR's
-- runs and findings stay. The retired storage (deepsec_records, setups, runs.audit, runs.focus) is dropped by a later release
-- once no release reads it.
delete from run_findings where run in (select id from runs where number = 0);
delete from findings where number = 0;
delete from runs where number = 0;
-- A run still waiting to start on the retired `codex-native` engine (a one-off asked before the upgrade) runs on `codex`, its
-- successor.
update runs set engine = 'codex' where engine = 'codex-native' and check_id is null and status in ('queued', 'running');
