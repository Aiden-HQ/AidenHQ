-- A pass finishes the `running` row it started, so one pass keeps one row and no marker is left reading as running.
grant update on src_meta.ingest_run to aidenhq_app;
