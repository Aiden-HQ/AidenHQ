-- The extraction a legacy vault retry kept for a revision before it was matched (the cutover carries it): a publish of the
-- revision with no extraction of its own uses it, so the work the old module already did is not asked for again.
alter table sources add column draft jsonb;
