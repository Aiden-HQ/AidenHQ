-- A finding's fix task is filed once by the kernel (`create_task` with `once`, keyed by the task's `finding:<id>` marker).
drop table filed;
