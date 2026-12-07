-- The fix and build tasks the Maintainer has filed: one per issue, ever. A label removed and added again, or a reopen,
-- never files a second (the task's marker is the key, repo in lower case).
create table filed (
  marker text primary key,
  at timestamptz not null default now()
);
