-- The apps that have served healthy at least once: an app's first healthy deploy says so once (product telemetry's build funnel),
-- whatever later happens to its deploy rows. Apps that already served are recorded now, so none of them reads as new.
create table first_served (
  app text primary key,
  at timestamptz not null default now()
);
insert into first_served (app) select distinct app from deploys where state in ('healthy', 'rolled_back') on conflict do nothing;
