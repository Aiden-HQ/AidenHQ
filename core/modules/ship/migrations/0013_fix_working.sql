-- Whether a fix task has a run at work now (`working`: from its `attempt.started` until its run ends) and whether it ever had one
-- (`ran`): an open task that ran and has no run at work, past the grace after its last activity (`at`), is idle and no longer keeps
-- its PR waiting. A task that never ran may be queued for a free slot, so it keeps waiting.
alter table fixes add column working boolean not null default false;
alter table fixes add column ran boolean not null default false;

-- The runs that began before this change were never seen: an open task may be at work now, so it is believed for a short while
-- (a run's end then clears it; one that reports none is ended after the stale window, 30 minutes from here).
update fixes set ran = true, working = true, at = now() - interval '150 minutes' where filed and not ended and task is not null;
