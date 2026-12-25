-- Contract phase of 0026-0028: `due` holds when a PR is next taken and `fixes.run` a fix's state; nothing in core-2026.12.12.4 (the
-- required stop every host has run) reads or writes these any more.
drop table owed_calls, round_claims, health_failing, health_told;
alter table adoptions drop column handed_by, drop column next_at, drop column fails, drop column deferrals;
alter table pending drop column kind, drop column ready_at, drop column tries;
alter table fixes drop column ended, drop column working, drop column ran, drop column capped;
