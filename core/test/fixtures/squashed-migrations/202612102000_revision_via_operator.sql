-- A platform operator's pause of one agent (`POST /v1/ops/pause {agent}`) is a revision made `via` the operator, so resume can tell its own
-- pause from the owner's.
alter table core.revisions drop constraint revisions_via_check;
alter table core.revisions add constraint revisions_via_check check (via = any (array['board', 'mcp', 'page', 'agent', 'module', 'import', 'updater', 'operator']));
