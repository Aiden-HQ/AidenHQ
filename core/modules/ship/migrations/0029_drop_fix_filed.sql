-- Every fix row is Ship's own now (no import writes one), so `filed` no longer tells rows apart. A row an import once left open
-- (its task may have closed before the import and sends no end) is ended, so it cannot park a PR once nothing excludes it.
update fixes set run = 'ended', ended_at = coalesce(ended_at, now()) where not filed and run <> 'ended';
alter table fixes drop column filed;
