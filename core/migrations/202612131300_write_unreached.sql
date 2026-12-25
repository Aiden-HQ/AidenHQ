-- A failed write whose vendor refusal proves the connection's identity could not reach the destination (a `reach` no_effect,
-- or no credential at all): a routed send may try its next leg. Read by `ToolResult.unreached`.
alter table core.writes add column unreached boolean not null default false;
