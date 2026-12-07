-- The reconcile pass (src/reconcile.ts, legacy apps-mcp loops.ts reconcileTick): each app's auto-deploy ask, the commit its
-- branch moved to (null: its first deploy, at the branch's head). `tries` counts the deploys filed for it, `filed_at` the
-- newest; `raised`: its third try never ran, and the incident said so.
create table auto_deploys (
  app text primary key,
  sha text,
  -- Known only to the pass: the deploy it files carries it, and so marks itself the pass's own.
  token text not null,
  position bigint not null default 0,
  tries integer not null default 0,
  filed_at timestamptz,
  raised boolean not null default false
);

-- A deploy the reconcile pass made (`auto`), and one whose commit opts out of the post-deploy watch's rollback. A generation
-- the watch rolled back is never a rollback target again.
alter table deploys add column auto boolean not null default false;
-- Whether the generation got a container (a start the launcher refused did not): only a started one settles an auto-deploy.
alter table deploys add column started boolean not null default true;
alter table deploys add column no_auto_rollback boolean not null default false;
alter table deploys drop constraint deploys_state_check;
alter table deploys add constraint deploys_state_check check (state in ('starting', 'healthy', 'failed', 'rolled_back'));

-- Whether a deploy ask is the reconcile pass's own (its token matched), carried across a build hand-off.
alter table pending_deploys add column auto boolean not null default false;

-- The post-deploy watch (src/health.ts): an app's consecutive failing looks at one generation; `owed`: the rollback was filed.
create table watch_streaks (
  app text primary key,
  gen integer not null,
  first timestamptz not null default now(),
  count integer not null,
  why text not null,
  owed boolean not null default false
);

-- The chief of staff's app alerts (src/health.ts, legacy board app-watch.ts): each is filed once, by its key (an incident's id,
-- or an app's memory on one day).
create table alerts_filed (
  key text primary key,
  at timestamptz not null default now()
);
