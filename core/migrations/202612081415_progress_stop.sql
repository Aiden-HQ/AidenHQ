-- A run that stops making progress is stopped (legacy's dispatch watchdog, ADR 0024): its box's stop reason says so, and
-- the reason's words (`run_state.stalled`) become the notice on its task.
alter table core.sandboxes drop constraint sandboxes_stop_reason_check;
alter table core.sandboxes add constraint sandboxes_stop_reason_check
  check (stop_reason in ('deadline', 'stopped', 'superseded', 'reassigned', 'disabled', 'closed', 'progress'));
