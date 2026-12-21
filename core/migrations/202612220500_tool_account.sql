-- The sign-in a vendor tool only a second account lists is called with when a call names no account (tools.ts `listOf`); null: the default's.
alter table core.tools add column account text;
