-- The check each change request's head was asked for: a merge needs that check's passing receipt on that exact head.
create table changes (
  repo text not null,
  number integer not null,
  head text not null,
  check_id text not null,
  primary key (repo, number, head)
);
