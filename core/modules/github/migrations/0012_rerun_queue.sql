-- A run `pr_rerun` cancelled to clear a job stuck queued, waiting for GitHub to finish cancelling it before the tick re-runs it at the same head (`src/upkeep.ts` `rerunTick`).
create table rerun_queue (
  repo text not null,
  number integer not null,
  head text not null,
  run bigint not null,
  attempt integer not null default 1,
  more boolean not null default false,
  queued_at timestamptz not null default now(),
  tries integer not null default 0,
  retry_at timestamptz not null default now(),
  primary key (repo, run)
);

-- Where the next `pr_rerun` probe starts for a head, so a head with more active runs than one call probes still reaches the rest on a later call.
create table rerun_probe (
  repo text not null,
  head text not null,
  next integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (repo, head)
);
