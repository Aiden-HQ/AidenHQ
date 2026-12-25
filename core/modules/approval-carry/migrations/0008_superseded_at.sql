-- Set when a newer verdict for the PR lands (manifest `retention`), cleared if the PR returns to this binding. Null on the PR's latest verdict.
alter table verdicts add column superseded_at timestamptz;
update verdicts v set superseded_at = now() where exists (select 1 from verdicts n where n.repo = v.repo and n.number = v.number and n.at > v.at);
create index verdicts_superseded on verdicts (superseded_at) where superseded_at is not null;
