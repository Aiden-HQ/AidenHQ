-- A re-rendered context starts the next run's thread fresh until a box launches with that prefix.
alter table core.contexts add column fresh_thread boolean not null default false;
