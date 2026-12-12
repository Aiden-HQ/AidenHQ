-- Contract phase: a deploy's replaced generation, restart baseline and deadline are derived from `core.apps` and the launcher, and
-- core-2026.12.12.4 (the required stop every host has run) no longer reads or writes these columns.
alter table deploys drop column prev_gen, drop column baseline, drop column judge_by;
