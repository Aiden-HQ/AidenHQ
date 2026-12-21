-- Whether the calendar events offered to meeting_match covered the whole window: an unmatched result may be
-- resolved off-calendar only from a complete calendar.
alter table decisions add column calendar_complete boolean not null default false;
