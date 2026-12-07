-- Each consumer agent's read position (`seq`) per source view and filter (filter_key '' = unfiltered), moved by source_ack.
create table cursors (
  agent text not null,
  view text not null,
  filter_key text not null default '',
  seq bigint not null,
  updated_at timestamptz not null default now(),
  primary key (agent, view, filter_key)
);

-- What people ask of an app (the gate forwards each request; the kernel files the viewer's thread). `thread` is the viewer's
-- own task for an ask or an action: its reply is read there and nowhere else. An access request and the app's own feedback
-- are open until the app builder answers.
create table requests (
  id text primary key check (id ~ '^req_[0-9a-f]{12}$'),
  app text not null,
  kind text not null check (kind in ('ask', 'action', 'access', 'feedback')),
  email text not null,
  name text not null default '',
  role text not null default '',
  text text not null default '',
  context text,
  action text,
  inputs jsonb,
  thread text,
  status text not null default 'open' check (status in ('open', 'done', 'declined', 'answered')),
  reply text,
  at timestamptz not null default now(),
  replied_at timestamptz,
  replied_by text
);
create index requests_open on requests (app, status, at);
create index requests_viewer on requests (app, email, at desc);

-- Who changed whose role on a shared app, and which request asked.
create table role_changes (
  id bigint generated always as identity primary key,
  app text not null,
  email text not null,
  was text,
  role text,
  by_agent text not null,
  requested_by text not null,
  request_id text,
  at timestamptz not null default now()
);
create index role_changes_app on role_changes (app, id desc);

-- The Studio's build records: one per app (or new teammate) being built or changed (`app_build_update`).
create table builds (
  key text primary key,
  body jsonb not null,
  stage text not null,
  updated_at bigint not null
);

-- People across sources: one row per human, and each source identity (src_<source>.users) linked to one. A proposal is
-- never overwritten; deciding one (person_identity_decide) is the librarian's, and records who and why.
create table person (
  person_id bigint generated always as identity primary key,
  display_name text,
  email text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table person_identity (
  source text not null,
  source_user_id text not null,
  person_id bigint not null references person on delete cascade,
  confidence real not null,
  status text not null check (status in ('proposed', 'approved', 'rejected')),
  evidence text not null,
  display_name text,
  email text,
  proposed_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by text,
  decision_reason text,
  primary key (source, source_user_id)
);
create index person_identity_person on person_identity (person_id);
create view people_identities as
  select p.person_id, p.display_name as person_name, p.email as person_email, i.source, i.source_user_id, i.display_name, i.email,
    i.status, i.confidence, i.evidence, i.proposed_at, i.decided_at, i.decided_by, i.decision_reason
  from person p join person_identity i using (person_id);
comment on view people_identities is 'Who is who across sources: each source user id (join src_<source>.users on user_id) linked to a person. status proposed = matched on the same email in two or more sources, not yet confirmed by the librarian; approved = confirmed. Users not listed are unlinked. Never link people by name yourself.';

-- Agents read the people tables through warehouse_query (its search path names this schema).
do $$
begin
  execute format('grant usage on schema %I to agents_open', current_schema());
  execute format('grant select on person, person_identity, people_identities to agents_open');
end $$;
