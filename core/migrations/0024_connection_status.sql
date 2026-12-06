-- What the Board shows of a connection, beside 3a's status and problem. A row that is `needs_connect` with no
-- `last_ok_at` was never connected. `bulk_ingest` is the owner's "Ingest everything" toggle for the connection.
alter table core.connections
  add column account text,
  add column lines jsonb,
  add column accounts jsonb,
  add column connected_at timestamptz,
  add column last_ok_at timestamptz,
  add column bulk_ingest boolean not null default false,
  -- Signed out only because its saved accounts no longer fit its destination: they may fit again.
  add column unbound boolean not null default false;
-- A connection signed in before this column existed once worked: its accounts' sign-ins say when.
update core.connections c set connected_at = case when c.status = 'connected' then a.at end, last_ok_at = a.at
  from (select workspace_id, connection, max(connected_at) as at from core.connection_accounts group by workspace_id, connection) a
  where c.workspace_id = a.workspace_id and c.name = a.connection;
