-- The kernel's own liveness, so a fleet read tells a stalled source fleet from a host that slept or restarted: one row per
-- workspace, rewritten by each scheduler pass at most once a minute with the process start (`boot`), the monotonic uptime it
-- reports (`uptime_ms`) and the wall clock at that write (`at`). `events` keeps the last two hours of `{"at", "kind"}` marks
-- (`boot` when the process restarted, `suspend` when wall time passed that monotonic time did not) so a gap the Steward reads
-- late still carries the restart or sleep that explains it. One row, one write a minute.
create table core.kernel_heartbeat (
  workspace_id uuid not null primary key references core.workspaces,
  at timestamptz not null,
  boot timestamptz not null,
  uptime_ms bigint not null check (uptime_ms >= 0),
  events jsonb not null default '[]'
);
