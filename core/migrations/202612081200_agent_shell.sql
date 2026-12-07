-- An agent's shell (setting `agent_shell`): one box per run of an agent, kind `shell`, with the agent and task it serves.
alter table core.sandboxes drop constraint sandboxes_kind_check;
alter table core.sandboxes add constraint sandboxes_kind_check check (kind in ('session', 'check', 'build', 'claude', 'shell'));
