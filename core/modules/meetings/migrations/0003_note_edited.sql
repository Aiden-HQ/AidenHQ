-- A note the owner edited by hand in the legacy vault (the cutover carries the edited text): a later publish keeps it as written.
alter table meetings add column note_edited boolean not null default false;
