-- A comment the owner's operator (their own Claude, through the owner MCP) posted for them: set in code from how it came in,
-- never from its text.
alter table core.comments add column operator boolean not null default false;
