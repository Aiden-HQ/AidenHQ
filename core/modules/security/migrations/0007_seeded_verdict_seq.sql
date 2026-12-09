-- A verdict carried from legacy must reach the source mirror, which fetches only `seq > cursor`: move the rows an earlier seed
-- left at 0 once. A row without a verdict stays at 0 so the mirror is not sent it again; the lock keeps a scan's sequence from
-- overtaking these.
select pg_advisory_xact_lock(hashtext('security.seq'));
update findings set seq = nextval('seq') where seq = 0 and verdict is not null;
