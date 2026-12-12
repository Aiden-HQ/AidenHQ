-- Code review runs each vendor's own reviewer: repository audits, deepsec and the one-off's focus are gone. Their runs and
-- findings go with them; a PR's runs and findings stay.
delete from run_findings where run in (select id from runs where number = 0);
delete from findings where number = 0;
delete from runs where number = 0;
drop table deepsec_records;
drop table setups;
alter table runs drop column audit, drop column focus;
