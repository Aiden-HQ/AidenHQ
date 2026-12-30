-- The retired ops-mcp meetings writer keyed src_meetings.meeting by mtg_<20 hex>; the module keys it by the calendar event id.
-- Drop a carried legacy row once a live row for that calendar event exists, so src_meetings.notes serves one note per
-- replaced meeting while a legacy note with no replacement yet stays.
do $$
begin
  if to_regclass('src_meetings.meeting') is null then return; end if;
  if not exists (
    select 1
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'src_meetings'
      and c.relname = 'meeting'
      and c.relkind in ('r', 'p')
      and a.attnum > 0
      and not a.attisdropped
      and a.attname in ('workspace_id', 'meeting_id', 'calendar_event_id', 'deleted')
    group by c.oid
    having count(*) = 4
  ) then
    return;
  end if;
  delete from src_meetings.meeting as legacy
  where legacy.meeting_id ~ '^mtg_[0-9a-f]{20}$'
    and legacy.calendar_event_id is distinct from legacy.meeting_id
    and exists (
      select 1 from src_meetings.meeting as live
      where live.workspace_id = legacy.workspace_id
        and live.meeting_id = legacy.calendar_event_id
        and live.calendar_event_id = live.meeting_id
        and live.deleted is not true
    );
end
$$;
