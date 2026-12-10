-- Action values only the owner may set through a tool (a label the owner applies on GitHub). The module still refuses
-- those values to agents; owner routing reads the declaration so the step reaches the owner instead of the tool's holders.
alter table core.tools add column owner_actions jsonb not null default '[]'::jsonb;
