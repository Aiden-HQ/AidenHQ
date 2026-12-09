-- A fix task Ship filed itself (not one carried over by the legacy import, whose task may have closed before the import and
-- never sends the end that clears it): only these keep a PR waiting while they are at work.
alter table fixes add column filed boolean not null default false;
