-- A wake's kind: a `reminder` is a run's own timed note; a `retry` is a run the machinery cut off (the progress watchdog, ADR 0024)
-- coming back after its backoff, as legacy's scheduled "retry" wake did. Delivered as the input kind of the same name.
alter table core.wakes add column kind text not null default 'reminder' check (kind in ('reminder', 'retry'));
