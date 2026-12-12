-- One record per model call, on the spend row the call settles (retries stay as their own `try` rows): how long the call
-- took, how long its first output took, what it came to (ok, or a provider outcome kind) and the HTTP status the vendor
-- answered. Null where the call's boundary cannot observe it (a plan session's HTTP fields).
alter table core.spend
  add column latency_ms integer,
  add column first_token_ms integer,
  add column outcome text,
  add column http_status integer;

-- The price list a provider last served, per provider and its non-secret account id (a plan login), so a start has prices
-- before the first refresh finishes.
create table core.model_catalogs (
  workspace_id uuid not null references core.workspaces(id),
  provider text not null,
  account text not null default '',
  models jsonb not null,
  fetched_at timestamptz not null default now(),
  primary key (workspace_id, provider, account)
);
grant select, insert, delete, update on table core.model_catalogs to aidenhq_app;
