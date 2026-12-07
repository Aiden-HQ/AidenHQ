-- When a finding last changed in a way an agent should see: the mirror's event time. `last_seen` moves every scan, so it
-- cannot date a change.
alter table findings add column changed_at timestamptz not null default now();
