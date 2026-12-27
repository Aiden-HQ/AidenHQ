-- Legacy rows used -infinity to mean due now, which hides when the work became due from the worklist grace period.
-- Give them a real due time so the grace period applies.
update files
set next_at = now()
where next_at = '-infinity'::timestamptz;

update sources
set next_at = now()
where next_at = '-infinity'::timestamptz;

update publications
set next_at = now()
where next_at = '-infinity'::timestamptz;
