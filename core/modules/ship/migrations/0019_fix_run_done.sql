-- Whether a fix task's last run finished cleanly (`attempt.done`): the kernel then reports the task once it has nothing left to wake
-- it (`task.unarmed`), so Ship's idle grace no longer ends it. Any other end, a run start or a reopen clears it. Rows from before
-- this change keep the grace.
alter table fixes add column run_done boolean not null default false;
-- The kernel's `task.unarmed` for the fix's task, since its last run start or reopen: the PR's round ends the fix.
alter table fixes add column unarmed boolean not null default false;
-- The `item` of that `task.unarmed`: the close names it, so the kernel ends the task only while that episode is still current.
alter table fixes add column unarmed_item text;
