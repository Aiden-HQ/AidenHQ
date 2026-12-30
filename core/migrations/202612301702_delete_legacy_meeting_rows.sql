-- The retired ops-mcp meetings writer keyed src_meetings.meeting by mtg_<20 hex>; the module keys it by the calendar event id.
-- Drop the carried legacy rows so src_meetings.notes serves one note per meeting.
do $$
begin
  if to_regclass('src_meetings.meeting') is null then return; end if;
  delete from src_meetings.meeting where meeting_id ~ '^mtg_[0-9a-f]{20}$' and calendar_event_id is distinct from meeting_id;
end
$$;
