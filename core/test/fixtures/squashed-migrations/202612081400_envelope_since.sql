-- A standing run's spend window (ADR 0024): a sandbox envelope reserved for an owner chat or a subscription's task carries
-- the owner-day start, so its model calls count toward the task's cap from then, as the loop's own calls do.
alter table core.spend add column since timestamptz;
