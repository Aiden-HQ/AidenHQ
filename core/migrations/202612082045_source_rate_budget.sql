-- One account's shared vendor-read pace: the next instant a scope of this account may start a read.
alter table core.source_accounts add column rate_next_at timestamptz;
