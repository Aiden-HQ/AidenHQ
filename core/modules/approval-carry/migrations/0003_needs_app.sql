-- A repo the checker App is not installed on (or not set up for): a set-up state, not a transient error. The settings pass
-- records it and stops retrying on every event; it looks again once `retry_at` has passed and resumes by itself when the read works.
create table needs_app (
  repo text primary key,
  since timestamptz not null default now(),
  retry_at timestamptz not null
);
