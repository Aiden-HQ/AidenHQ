-- The kernel's `task.unarmed` now covers every run end (finish, parked failure, refusal), so Ship's 10-minute idle grace is gone:
-- `run_done` (which chose between the grace and the 3-hour backstop) and the `unarmed` flag (`unarmed_item` alone says it) are unused.
alter table fixes drop column run_done;
alter table fixes drop column unarmed;
