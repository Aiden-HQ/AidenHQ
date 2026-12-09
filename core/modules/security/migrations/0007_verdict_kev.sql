-- The KEV listing a verdict judged: a later listing is new evidence the verdict did not see, while a resubmission
-- against the same listing remains a no-op.
alter table findings add column at_kev boolean, add column at_kev_added date;
-- An existing verdict judged the listing the store holds for it, so record that: a null at_kev reads as a changed listing
-- (`kev is distinct from at_kev`) and the next scan would clear every verdict the install already has.
update findings set at_kev = kev, at_kev_added = kev_added where verdict is not null;
