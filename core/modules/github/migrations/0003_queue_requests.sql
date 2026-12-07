-- A merge-queue entry GitHub accepted (its async merge request, `details.uuid`), per PR head: followed on its own GET until it
-- settles, so the code host never asks again while GitHub still holds one.
create table queue_requests (
  repo text not null,
  number integer not null,
  head text not null,
  uuid text not null,
  asked_at timestamptz not null default now(),
  primary key (repo, number, head)
);
