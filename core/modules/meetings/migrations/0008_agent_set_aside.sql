-- An agent leaves an unmatched revision without a note on its own decision; the owner's ignore stays its own.
alter table decisions drop constraint if exists decisions_decided_by_check;
alter table decisions add constraint decisions_decided_by_check check (decided_by in ('matcher', 'owner', 'agent'));
