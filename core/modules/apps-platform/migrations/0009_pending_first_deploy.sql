-- An app the core declares but has no deploy for yet: when the health tick first saw it pending, so a first deploy that never
-- lands is raised past FIRST_DEPLOY_S (src/unready.ts) instead of sitting unmonitored. One row per app, dropped once it deploys.
create table pending_first_deploy (
  app text primary key,
  since timestamptz not null default now()
);
