-- Rounds age out by `recorded_at` (null while open), and their scans with them.
alter table scans drop constraint scans_round_fkey, add constraint scans_round_fkey foreign key (round) references rounds (id) on delete cascade;
-- A pass ages out once a later one replaced it: the latest is always kept (`scan_status` and the retired-image check read it). Earlier ones count from now.
alter table passes add column superseded_at timestamptz;
update passes set superseded_at = now() where id <> (select max(id) from passes);
