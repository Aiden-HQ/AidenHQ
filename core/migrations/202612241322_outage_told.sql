-- A down connection is told once per outage: `outage_told` is the `outage_since` already told, kept past the notice's own receipt.
alter table core.connections add column outage_told timestamptz;

-- An outage a day old was already told (daily until now).
update core.connections set outage_told = outage_since where status = 'problem' and outage_since <= now() - interval '24 hours';
