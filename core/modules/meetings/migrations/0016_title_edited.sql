-- A title corrected through meeting_note_correct outranks later calendar refreshes.
alter table meetings add column title_edited boolean not null default false;
