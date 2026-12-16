-- Title hints are parsed from the source title on read, so a revision registered before a parser or owner-timezone
-- change gets corrected hints on its next pass. Make the revisions waiting on the matcher due now so they re-read their
-- window and re-score immediately instead of waiting out their backoff.
update sources
set next_at = '-infinity', claim = null, claim_until = null
where status in ('pending', 'unmatched', 'matched');
