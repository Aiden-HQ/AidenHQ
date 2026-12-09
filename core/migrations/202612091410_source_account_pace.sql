-- A vendor's rate limit belongs to the account (its credential), not to the scope that met it. It is kept on the account row,
-- one row per limit, instead of moving every scope's `next_at` (thousands of rows per limit, which deadlocked):
-- `paused_until` no pass of the account starts before; `limited_until` the end of the pause the last counted limit set (a
-- limit inside it is the same limit, and only a read sent after it widens the bound again); `limits` counts limits in a row (the backoff when the vendor names no
-- wait); `max_passes` bounds the account's passes in flight after a limit (halved on a limit, one more per good page, gone
-- again once it is wide), so a pause that ends never starts every due scope at once.
alter table core.source_accounts
  add column paused_until timestamptz,
  add column limited_until timestamptz,
  add column limits integer not null default 0 check (limits >= 0),
  add column max_passes integer check (max_passes >= 1);
