-- A task the Fleet Steward files for the agent it reports to, carrying a call the owner's own standing decisions reserve
-- to them and none of the four `owner` classes fits: `ask` on it reaches the owner, and the owner's answer lands there.
-- The flag is written only by `task_create` when the Steward asks for it; never inferred from a title or a marker.
alter table core.tasks add column owner_decision boolean not null default false;
