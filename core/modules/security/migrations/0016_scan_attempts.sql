-- A scan check that ends with no receipt is retried with a fresh check: this counts the attempts started so the retry is bounded.
alter table scans add column attempts integer not null default 0;
update scans set attempts = 1 where check_id is not null;
