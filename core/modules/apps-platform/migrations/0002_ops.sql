-- One deploy, restart or rollback per app at a time: the running operation's claim.
create table ops (app text primary key, since timestamptz not null default now());
