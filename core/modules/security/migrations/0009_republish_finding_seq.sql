-- finding_seq arrived with verdict evidence versions; rows an install already mirrored predate the column, so move every
-- finding's sequence once: the source sends them again and writes them as history, filling the column without announcing a change.
select pg_advisory_xact_lock(hashtext('security.seq'));
create table if not exists republish (id integer primary key default 1, high bigint not null, cursor bigint);
alter table findings add column if not exists republish_seq bigint;
-- The source cursor the fetch passes at or above a row's old sequence says the mirror has it; one recorded but not yet polled keeps its live path.
update findings set republish_seq = seq;
update findings set seq = nextval('seq');
insert into republish (id, high) select 1, max(seq) from findings having max(seq) > 0;
