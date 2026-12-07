-- The kernel's own liveness, so a fleet read tells a stalled source fleet from a host that slept or restarted: one row per
-- workspace, rewritten by each scheduler pass at most once a minute with the process start (`boot`), the monotonic uptime it
-- reports (`uptime_ms`), the wall clock at that write (`at`) and when a jump between two of its own ticks was seen
-- (`jumped_at`: wall time passed that monotonic time did not, a suspend). One row, one write a minute.
create table core.kernel_heartbeat (
  workspace_id uuid not null primary key references core.workspaces,
  at timestamptz not null,
  boot timestamptz not null,
  uptime_ms bigint not null check (uptime_ms >= 0),
  jumped_at timestamptz
);
