-- An agent's title (its one-line role): a manifest default an instance may override like its description, so both live on the agent's row.
alter table core.agents add column title text not null default '';
