-- When every check of a round has ended and its one pass is still owed: a settle that cannot complete must not hold the
-- scanner open, so a round past its bounded wait is failed and the next one can start.
alter table rounds add column settle_owed_at timestamptz;
