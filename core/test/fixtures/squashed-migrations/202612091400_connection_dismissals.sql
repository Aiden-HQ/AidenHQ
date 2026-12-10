-- What the owner set aside on a connection: the sign-in report's suggestions they dismissed (by line key), and whether they
-- skipped its module's setup.
alter table core.connections
  add column dismissed text[] not null default '{}',
  add column setup_skipped boolean not null default false;
