-- A box whose session the kernel proved can never work (its record no longer parses) is stopped as a `fault`, apart from a
-- box that made no progress: one is a defect, parked and told once; the other a machinery interruption, resumed.
alter table core.sandboxes drop constraint sandboxes_stop_reason_check;
alter table core.sandboxes add constraint sandboxes_stop_reason_check
  check (stop_reason = any (array['deadline', 'stopped', 'superseded', 'reassigned', 'disabled', 'closed', 'progress', 'fault']));
