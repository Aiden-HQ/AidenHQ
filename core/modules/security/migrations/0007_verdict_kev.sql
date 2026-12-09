-- The KEV listing a verdict judged: a later listing is new evidence the verdict did not see, while a resubmission
-- against the same listing remains a no-op.
alter table findings add column at_kev boolean, add column at_kev_added date;
