-- The scheduler's own beat, kept apart from the kernel heartbeat delivery health may also write: a responsive delivery
-- health loop must not hide a wedged scheduler from the all-sources stall read. Existing rows were written by the
-- scheduler, so their `at` is the last scheduler beat.
alter table core.kernel_heartbeat add column scheduler_at timestamp with time zone;
update core.kernel_heartbeat set scheduler_at = at;
