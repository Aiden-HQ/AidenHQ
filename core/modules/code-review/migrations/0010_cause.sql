-- The event position that published a failed run's whole cause on the PR: claimed once, so one failure is one comment. The
-- commit status description is capped at 140 characters, so the cause cannot live there.
alter table runs add column cause_position text;
