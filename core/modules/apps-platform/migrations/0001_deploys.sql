-- Each generation the platform started for an app: its image and commit, and how it ended. A rollback and a restart are
-- generations too; the newest healthy one is what a restart runs again, the one before it what a rollback runs.
create table deploys (
  app text not null,
  gen integer not null,
  image text not null,
  sha text,
  kind text not null check (kind in ('deploy', 'restart', 'rollback')),
  state text not null check (state in ('starting', 'healthy', 'failed')),
  detail text,
  at timestamptz not null default now(),
  primary key (app, gen)
);
