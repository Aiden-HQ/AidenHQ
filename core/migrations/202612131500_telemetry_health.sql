-- Why an ingest pass failed, as the pass decided it (sources/decide.ts): product telemetry counts these (lifecycle/telemetry-health.ts),
-- never the error text.
alter table src_meta.ingest_run add column failure text check (failure in ('error', 'rate_limited', 'auth', 'walk', 'overran'));
