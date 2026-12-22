-- Who may give an agent a tool, from its manifest (`tools.owner_granted`, `tools.owner_only`): any grant, only one the owner saves
-- directly, or none (the owner's own page action).
alter table core.tools add column grants text not null default 'any' check (grants in ('any', 'owner', 'none'));
-- The owner saved this grant directly while the tool was one only the owner grants: what an owner-granted tool needs to run.
alter table core.grants add column by_owner boolean not null default false;
-- A module's wait that resumes the run that armed it: the authority that run had, which its wake carries. Null: a wake is external.
alter table core.fact_waits add column authority text check (authority in ('owner', 'external'));
