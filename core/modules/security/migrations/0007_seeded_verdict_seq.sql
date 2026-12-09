-- A row carried from legacy with a verdict is news to the source mirror (it fetches `seq > cursor`). Before this fix the seed gave
-- every carried row sequence 0, so a store seeded by it keeps its verdicts where the mirror never sees them: move those rows once,
-- leaving the rows without a verdict at 0 so the mirror is not sent them again. A store seeded after the fix has none at 0 with a
-- verdict, so this finds nothing.
update findings set seq = nextval('seq') where seq = 0 and verdict is not null;
