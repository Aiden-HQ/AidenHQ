-- What the Board shows of a connection, beside 3a's status and problem. A row that is `needs_connect` with no
-- `last_ok_at` was never connected. `bulk_ingest` is the owner's "Ingest everything" toggle for the connection.
alter table core.connections
  add column account text,
  add column lines jsonb,
  add column accounts jsonb,
  add column connected_at timestamptz,
  add column last_ok_at timestamptz,
  add column bulk_ingest boolean not null default false;
