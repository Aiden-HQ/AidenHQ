-- The settler answers a child whose requester is gone (a closed or user-assigned parent, a disabled agent).
alter table core.agents add column settler boolean not null default false;
create unique index agents_one_settler on core.agents (workspace_id) where settler and enabled;
