-- A service that runs only once the owner starts setting it up (module API 3.32): when Connect was pressed, and why the last start failed.
alter table core.connections add column setup_started_at timestamptz, add column setup_problem text;
