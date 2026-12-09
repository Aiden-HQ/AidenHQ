-- When an app's auto-deploy ask was first made: a first deploy (no sha) still unsettled long after is a stalled one, said by an alert
-- (src/health.ts) instead of sitting unmonitored.
alter table auto_deploys add column asked_at timestamptz not null default now();
