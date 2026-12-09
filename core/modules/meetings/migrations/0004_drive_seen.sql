-- The Drive modifiedTime each document was last registered at, even when the text was unchanged (the revision row keeps its first
-- one): a listing row at or before it needs no registration, so a scan with nothing new asks no model.
alter table sources add column drive_modified_at timestamptz;
update sources set drive_modified_at = modified_at;
