-- An ordinary live poll runs from the scheduler under an expiring claim: `live_run` names it and `live_until` expires it
-- unless the pass renews it. An engine run's claim has none.
alter table core.source_scopes add column live_until timestamptz;
