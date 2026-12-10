-- Ship's health survives a restart: the passes failing now, and what it last told the kernel. ok is told only with evidence, a
-- success observed after the degraded report (`evidence`), never because a new process forgot what failed.
create table health_failing (key text primary key, since timestamptz not null, last timestamptz not null, count int not null, err text not null);
-- `sent`: the kernel took the report (recorded before it is told, so a stop between is told again).
create table health_told (one boolean primary key default true check (one), said text not null, evidence text, sent boolean not null default false);
-- What the release before told is unknown (it kept its state in memory): the first pass that succeeds is the evidence that clears it.
insert into health_told (said, sent) values ('unknown', true);
