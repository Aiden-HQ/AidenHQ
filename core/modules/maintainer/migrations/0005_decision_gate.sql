-- When the escalation gate began: a needs-decision the fleet placed before it is re-judged once by the sweep (`decisions.checked`).
create table gate (at timestamptz not null);
insert into gate (at) values (now());
