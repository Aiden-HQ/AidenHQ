-- A decision stores its work item's origin key, the prefix of the wait name `waitName` builds; the column says so.
alter table core.decisions rename column wait_key to origin_key;
