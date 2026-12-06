-- The advisories open against the installed modules, as the last check left them, and the ones the owner was told of.
create table advisories (
  id text primary key,
  marketplace text not null,
  module text not null,
  severity text not null,
  fixed text not null default '',
  summary text not null,
  url text not null default ''
);
create table advisory_notices (id text primary key, at timestamptz not null default now());
