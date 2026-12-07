-- The Maintainer's own state in mod_maintainer. Every feed event is settled once: `deliveries` keeps the effects an event
-- returned, so a re-delivered batch returns the same effects and files nothing twice.
create table deliveries (
  position text primary key,
  effects jsonb not null
);

-- The trusted needs-decision issues: valid reports the per-author triage cap does not count, and the issues whose comments are read.
create table decisions (
  repo text not null,
  number integer not null,
  at timestamptz not null default now(),
  primary key (repo, number)
);

-- The triage runs of the last day, per outside author: a run is rejected while its issue is closed as not planned or a
-- duplicate, or carries invalid/duplicate; answered once a trusted collaborator vouched for it (a fix label, needs-decision).
create table triage_runs (
  repo text not null,
  number integer not null,
  author text not null,
  at timestamptz not null default now(),
  reject_labels text[] not null default '{}',
  closed_reject boolean not null default false,
  answered boolean not null default false,
  primary key (repo, number)
);
create index triage_runs_author on triage_runs (repo, author, at);
