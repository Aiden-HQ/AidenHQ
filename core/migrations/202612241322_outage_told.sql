-- A down connection is told once per outage: `outage_told` is the `outage_since` already told, kept past the notice's own receipt.
alter table core.connections add column outage_told timestamptz;

-- Already told, daily until now: a notice receipt (`outage:<name>:<date>`) dated a day or more after this outage began.
update core.connections c set outage_told = c.outage_since
 where c.status = 'problem' and exists (
   select 1 from events.keys k
    where k.workspace_id = c.workspace_id and k.source = 'connections' and starts_with(k.source_id, 'outage:' || c.name || ':')
      and right(k.source_id, 10) >= to_char((c.outage_since + interval '24 hours') at time zone 'UTC', 'YYYY-MM-DD'));
