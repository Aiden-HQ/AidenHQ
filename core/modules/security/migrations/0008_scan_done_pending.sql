-- The completion event a recorded round still owes: written with the round, retried with its stable source id.
alter table rounds add column scan_done_pending boolean not null default false;
alter table rounds add column scan_done_written integer not null default 0;
