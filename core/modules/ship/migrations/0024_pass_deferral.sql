-- A pass that cannot finish a duty or a PR's round inside its own deadline leaves it due for the next pass, never failed: a duty
-- waits out `wait_until` (raised by a doubling backoff when a pass is repeatedly cut) and a PR's `deferrals` count raises the same
-- backoff on its `next_at`, so a cut read never becomes a hot loop of immediate passes.
alter table duties add column wait_until timestamptz, add column deferrals integer not null default 0;
alter table adoptions add column deferrals integer not null default 0;
