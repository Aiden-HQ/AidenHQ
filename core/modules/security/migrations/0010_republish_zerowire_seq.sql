-- zerowire_seq arrived with briefing evidence versions; briefings an install already mirrored predate the column, so move
-- every briefing's sequence once: the source sends them again and writes them as history, filling the column without
-- announcing a change.
select pg_advisory_xact_lock(hashtext('security.seq'));
create table if not exists republish (id integer primary key default 1, high bigint not null);
alter table zerowire add column if not exists republish_seq bigint;
-- The source cursor the fetch passes at or above a briefing's old sequence says the mirror has it; one recorded but not yet
-- polled keeps its live path. The migration moves the rows, so every one of them is marked.
update zerowire set republish_seq = seq where republish_seq is null;
update zerowire set seq = nextval('seq') where republish_seq is not null;
insert into republish (id, high) select 1, max(seq) from zerowire having max(seq) > 0
  on conflict (id) do update set high = greatest(republish.high, excluded.high);
