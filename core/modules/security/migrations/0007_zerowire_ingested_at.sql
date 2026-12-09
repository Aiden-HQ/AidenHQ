-- When a briefing's current content reached this store. A verdict compares against this, not the briefing's publication
-- date: a briefing can be published before a verdict and ingested after it, and only the ingest is new evidence to review.
-- Existing rows keep their published date as the best available estimate, so an upgrade does not reopen every verdict at once.
alter table zerowire add column ingested_at timestamptz;
update zerowire set ingested_at = coalesce(published, now());
alter table zerowire alter column ingested_at set not null;
alter table zerowire alter column ingested_at set default now();
