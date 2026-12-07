-- Who changed an app's people roles, for the Access page's Changes list (legacy's app_access_log): the owner on the Board, an app
-- admin on the Access page, the maintaining agent for an access request (asked_by is the admin who asked).
create table core.app_access_log (
  id bigint generated always as identity primary key,
  workspace_id uuid not null,
  app text not null,
  -- The person's email, or '(default)' for the app's default role.
  subject text not null,
  before text,
  after text,
  by text not null,
  asked_by text,
  request_id text,
  at timestamptz not null default now(),
  foreign key (workspace_id, app) references core.apps (workspace_id, name) on delete cascade
);
create index app_access_log_app on core.app_access_log (workspace_id, app, id desc);
