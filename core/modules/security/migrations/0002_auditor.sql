-- App Auditor's state per repository: the running job, and when the last audit finished or failed.
create table auditor (
  repo text primary key,
  job text,
  done_at timestamptz,
  failed_at timestamptz
);
