-- The reference to the last chase draft filed for the owner, so a later run can find or withdraw it.
alter table obligations add column draft text;
