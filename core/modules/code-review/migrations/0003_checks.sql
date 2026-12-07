-- A review run is the `code-review` check the module starts itself: the check it started and the recipe hash it was asked
-- with, the verified receipt its recorded result carries, and each PR's base commit from its latest event.
alter table prs add column base_sha text;
alter table runs add column check_id text, add column check_hash text, add column receipt jsonb, add column started_at timestamptz;
create unique index runs_check on runs (check_id) where check_id is not null;
