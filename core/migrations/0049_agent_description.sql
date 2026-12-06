-- An agent's one-line routing contract, from its module's declaration: the team directory shows it, so agents and
-- module code pick the teammate whose description fits.
alter table core.agents add column if not exists description text not null default '';
