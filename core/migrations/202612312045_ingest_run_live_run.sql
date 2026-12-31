-- A pass's start marker names the run that wrote it, so a released claim finishes only its own interrupted row.
alter table src_meta.ingest_run add column if not exists live_run text;
