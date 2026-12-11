-- Whether the owner organised the meeting (null: unknown, as for every meeting stored before this), and whether its start is a
-- known date (false for an off-calendar meeting whose start could only be guessed from the document's edit time).
alter table meetings add column organized_by_owner boolean;
alter table meetings add column dated boolean not null default true;
