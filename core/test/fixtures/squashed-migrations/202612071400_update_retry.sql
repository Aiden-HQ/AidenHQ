-- A refused update's own target, so the owner's Retry re-runs exactly the release and manifest the reviewer refused, never
-- "whatever is newest". The kernel and manifest are read back from the row; older rows have neither and are not offered.
alter table core.update_refusals add column kernel text;
alter table core.update_refusals add column manifest jsonb;
