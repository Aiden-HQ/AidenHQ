-- One failed-write notice per delegated run: the attempt row outlives unresolved writes, so this claim does too.
alter table core.attempts add column write_failure_notified boolean not null default false;
