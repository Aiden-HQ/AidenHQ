-- The one-shot re-judge of needs-decision labels placed before the escalation gate is retired (owner, OD10).
drop table gate;
alter table decisions drop column checked;
