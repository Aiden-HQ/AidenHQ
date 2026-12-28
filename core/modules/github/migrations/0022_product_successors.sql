-- The open successor issue filed for a closed-completed product issue this account could not reopen, keyed by the closed
-- target it replaces so retries and concurrent calls open exactly one. `issue` is set once GitHub confirms the successor.
create table product_successors (
  repo text not null,
  fingerprint text not null,
  target integer not null,
  issue integer,
  mark text,
  claimed_at timestamptz not null default now(),
  primary key (repo, fingerprint, target)
);
