-- When the owner finished Get started: set once, so its after_setup routines are enqueued once in total.
alter table core.workspaces add column onboarded_at timestamptz;
