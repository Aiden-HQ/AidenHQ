-- A loaded module's foreign-runtime containers as its manifest declares them (phase 3b Task 10): the kernel derives the
-- host-apply body's foreign_enabled (official modules) and module_services (local and third-party) from these rows.
alter table core.modules add column services jsonb not null default '{}';
