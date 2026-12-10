-- Whether a fix task has a run at work now (its `attempt.started` until its run ends): an open task with no run at work, past the
-- grace after its last activity (`at`), is idle and no longer keeps its PR waiting.
alter table fixes add column working boolean not null default false;
