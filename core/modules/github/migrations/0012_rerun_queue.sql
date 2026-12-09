-- A run `pr_rerun` cancelled to clear a job stuck queued, waiting for GitHub to finish cancelling it before the tick re-runs
-- it at the same head (`src/upkeep.ts` `rerunTick`); `retry_at` paces the wait for the cancel, and a re-run that did not land.
create table rerun_queue (
  repo text not null,
  number integer not null,
  head text not null,
  run bigint not null,
  queued_at timestamptz not null default now(),
  tries integer not null default 0,
  retry_at timestamptz not null default now(),
  primary key (repo, run)
);
