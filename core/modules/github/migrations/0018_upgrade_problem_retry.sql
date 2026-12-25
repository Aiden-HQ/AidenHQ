-- Retryable `github_product_issue` outcomes clear `sent` and wait for `retry_at`; repeated failures back off so the
-- minute tick does not keep calling GitHub while the install's spend limit is reached.
alter table upgrade_problems
  add column tries integer not null default 0,
  add column retry_at timestamptz not null default now();
