-- The delivery uptime clock starts when the kernel's writers open, not at process boot (a kernel held behind the reopen
-- gate does no delivery until it opens), and pauses while the host is suspended: `writers_at` records that opening beside
-- `boot`, the process boot the heartbeat's restart and suspend evidence uses.
alter table core.kernel_heartbeat add column writers_at timestamp with time zone;
