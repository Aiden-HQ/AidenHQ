-- Needs-decision issues the fleet placed before the escalation gate are re-judged once by the sweep (`checked`), so the owner is not
-- left holding what the gate refuses. `gate` is when it began: a placement after it passed the gate.
alter table decisions add column checked boolean not null default false;
create table gate (at timestamptz not null);
insert into gate (at) values (now());
