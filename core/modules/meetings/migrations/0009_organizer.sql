-- Whether the owner organised the meeting (null: unknown, as for every meeting stored before this), and whether its start is a
-- known date (false for an off-calendar meeting whose start could only be guessed from the document's edit time).
alter table meetings add column organized_by_owner boolean;
alter table meetings add column dated boolean not null default true;
update meetings set dated = false where id like 'unscheduled:%' and not exists (select 1 from sources s where s.id = substr(meetings.id, 13) and (s.hints->>'start_hint' is not null or s.hints->>'date_hint' is not null));
