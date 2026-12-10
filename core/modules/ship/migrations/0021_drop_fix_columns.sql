-- Contract step: no release reads `fixes.run_done` or `fixes.unarmed` any more (#4168 ends a fix only on the kernel's `task.unarmed`), so they are dropped; `unarmed_item` stays.
alter table fixes drop column if exists run_done, drop column if exists unarmed;
