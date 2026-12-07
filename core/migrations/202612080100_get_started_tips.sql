-- Home's Tips: whether the owner hid them all, and which single tips they dismissed.
alter table core.get_started
  add column tips_hidden boolean not null default false,
  add column tips_dismissed text[] not null default '{}';
