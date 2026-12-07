-- A review run is the `code-review` check the module starts itself: the check it started and the recipe hash it was asked
-- with, the verified receipt its recorded result carries, and each PR's base commit and own words (title and description,
-- data for the reviewer) from its events.
alter table prs add column base_sha text, add column intent text;
alter table runs add column check_id text, add column check_hash text, add column receipt jsonb, add column started_at timestamptz,
  -- What a finished review left unread (the result's coverage.incomplete): the head passes, said as partial (legacy `complete`).
  add column partial text;
create unique index runs_check on runs (check_id) where check_id is not null;
-- The findings each recorded review reported, as it reported them: its post carries these (a finding's row holds the last
-- report and its outcome).
create table run_findings (
  run text not null references runs (id),
  id text not null,
  severity text not null,
  path text not null,
  line integer not null,
  title text not null,
  why text,
  evidence text,
  primary key (run, id)
);
-- A run waiting on an agent's word under the old wiring runs again as a check; a PR whose base is not known yet fails it
-- loudly until its next event records the base.
update runs set status = 'queued', posted = null where check_id is null and (status = 'running' or (status = 'done' and posted = 'pending'));
