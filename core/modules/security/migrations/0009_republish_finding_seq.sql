-- finding_seq arrived with verdict evidence versions; rows an install already mirrored predate the column, so move every
-- finding's sequence once: the source sends them again and writes them as history, filling the column without announcing a change.
select pg_advisory_xact_lock(hashtext('security.seq'));
create table if not exists republish (id integer primary key default 1, high bigint not null);
update findings set seq = nextval('seq');
insert into republish (id, high) select 1, max(seq) from findings having max(seq) > 0;
