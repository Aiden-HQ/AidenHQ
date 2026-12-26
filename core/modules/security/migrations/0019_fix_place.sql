-- Where a finding's fix goes: an image by its name, as every release gives it a new digest; anything else is its target. The same rule as `placeOf` (src/settle.ts).
alter table findings add column place text generated always as (
  case when target like 'image:%' and target !~ '^image:sha256:[0-9a-f]+(@|$)' then 'image:' || regexp_replace(regexp_replace(substr(target, 7), '@.*$', ''), ':[^:/]*$', '')
  else target end) stored;
drop index findings_fix;
create index findings_fix on findings (place, fix) where fix is not null;
-- A task filed for one digest closes, and its image's own is filed.
insert into follow_ups (target, whose) select distinct target, fix from findings where fix is not null and place <> target on conflict do nothing;
insert into follow_ups (target, whose) select distinct place, fix from findings where fix is not null on conflict do nothing;
