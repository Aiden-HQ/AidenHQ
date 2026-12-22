-- Bounded work passes (src/worker.ts): the health sweep resumes from a durable cursor, a redelivered pass keeps whether
-- more remained, and the people scan stages its pages so a later pass can finish and propose links.
create table health_cursor (
  id boolean primary key default true check (id),
  after text not null default ''
);

create table builds_cursor (
  id boolean primary key default true check (id),
  after text not null default ''
);

create table reconcile_cursor (
  id boolean primary key default true check (id),
  after text not null default ''
);

create table preview_cursor (
  id boolean primary key default true check (id),
  after text not null default ''
);

create table pending_sweep (
  id boolean primary key default true check (id),
  started_at timestamptz not null default now()
);

create table build_changes (
  id bigint generated always as identity primary key,
  build_key text not null,
  app text not null
);

alter table health_effects add column more boolean not null default false;
alter table preview_deliveries add column more boolean not null default false;
alter table pending_deploys add column rearmed_at timestamptz;

create table people_scan (
  id boolean primary key default true check (id),
  phase text not null check (phase in ('users', 'linked', 'plan', 'write')),
  source text not null default '',
  after_user text not null default '',
  linked_source text not null default '',
  linked_user text not null default '',
  after_email text not null default '',
  at timestamptz not null default now()
);
create table people_scan_sources (
  ordinal integer primary key,
  source text not null unique
);
create table people_scan_users (
  seq bigint generated always as identity,
  source text not null,
  user_id text not null,
  email text not null,
  display_name text,
  primary key (source, user_id)
);
create index people_scan_users_email on people_scan_users (email);
create table people_scan_linked (
  source text not null,
  source_user_id text not null,
  person_id bigint not null,
  primary key (source, source_user_id)
);
create table people_scan_proposals (
  email text primary key,
  display_name text,
  person_id bigint,
  members jsonb not null
);
