-- Whether a fix task's last run finished cleanly (`attempt.done`): the kernel then reports the task once it has nothing left to wake
-- it (`task.unarmed`), so Ship's idle grace no longer ends it. Any other end, a run start or a reopen clears it. Rows from before
-- this change keep the grace.
alter table fixes add column run_done boolean not null default false;
