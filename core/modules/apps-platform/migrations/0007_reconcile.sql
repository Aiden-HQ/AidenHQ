-- The reconcile pass (src/reconcile.ts, legacy apps-mcp loops.ts reconcileTick): each app's auto-deploy ask, the commit its
-- branch moved to (null: its first deploy, at the branch's head). `tries` counts its deploys that failed before getting running
-- (a build or host error; never a busy app), `filed_at` the newest filing.
create table auto_deploys (
  app text primary key,
  sha text,
  -- Known only to the pass: the deploy it files carries it, and so marks itself the pass's own.
  token text not null,
  position bigint not null default 0,
  tries integer not null default 0,
  filings integer not null default 0,
  filed_at timestamptz
);

-- A deploy the reconcile pass made (`auto`), and one whose commit opts out of the post-deploy watch's rollback. A generation
-- the watch rolled back is never a rollback target again.
alter table deploys add column auto boolean not null default false;
-- The ask a deploy of the pass's served (its token): a started one settles that ask.
alter table deploys add column auto_token text;
-- Whether the generation got a container (a start the launcher refused did not): only a started one settles an auto-deploy.
alter table deploys add column started boolean not null default true;
alter table deploys add column no_auto_rollback boolean not null default false;
alter table deploys drop constraint deploys_state_check;
alter table deploys add constraint deploys_state_check check (state in ('starting', 'healthy', 'failed', 'rolled_back'));

-- The reconcile pass's token on its own deploy ask, carried across a build hand-off: the ask deploys only while it is still
-- the app's current auto-deploy ask.
alter table pending_deploys add column auto text;

-- The post-deploy watch (src/health.ts): an app's consecutive failing looks at one generation; `filed_at`/`tries`: its rollback
-- filings (filed again while the generation still serves, a few times).
create table watch_streaks (
  app text primary key,
  gen integer not null,
  first timestamptz not null default now(),
  count integer not null,
  why text not null,
  filed_at timestamptz,
  tries integer not null default 0
);

-- The chief of staff's app alerts (src/health.ts, legacy board app-watch.ts): each is filed once, by its key (an incident's id,
-- or an app's memory on one day).
create table alerts_filed (
  key text primary key,
  at timestamptz not null default now()
);
