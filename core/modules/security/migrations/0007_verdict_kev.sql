-- The KEV listing a verdict judged: a later listing is new evidence the verdict did not see, while a resubmission
-- against the same listing remains a no-op.
alter table findings add column at_kev boolean, add column at_kev_added date;
-- A verdict recorded before these columns holds no proof it judged the KEV listing the store now shows: a scan can carry a
-- listing CISA published earlier but this store only recorded after the verdict. A row that is not KEV carries no listing to
-- judge, so its snapshot is filled; a KEV verdict keeps at_kev null and the sweep re-judges it.
update findings set at_kev = kev, at_kev_added = kev_added where verdict is not null and kev is not true;
