-- A dismissal a person or Ship asked for while the checker App was gone: kept as asked, not retried as a failing event,
-- and applied by the settings pass once the App works again (or dropped when it no longer matches the live PR).
create table pending_dismissals (
  repo text not null,
  number integer not null,
  head text not null,
  review_ids bigint[] not null,
  at timestamptz not null default now(),
  primary key (repo, number, head)
);
