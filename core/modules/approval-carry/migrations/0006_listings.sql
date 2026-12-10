-- A repo whose open PRs are owed a listing: the settings pass (a repo newly enabled or switched, or the checker App's hourly look) records it
-- and the due pass reads GitHub, marks each open PR due and clears the row. A failed read waits (`tries`: 5 minutes doubling to 6 hours).
create table listings (
  repo text primary key,
  tries integer not null default 0,
  next_at timestamptz not null default now()
);
