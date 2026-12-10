-- An agent that is only a module's own identity (its `calls.as`): it stays enabled so its calls run, but it is never a work
-- target the owner or an agent can assign a task to. Written from the module's `agents.<key>.internal`.
alter table core.agents add column internal boolean not null default false;
