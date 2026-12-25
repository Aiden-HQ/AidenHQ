-- An alert decision committed under the item lock owes its notice: the row keeps it recoverable if the process stops before
-- the notice is sent, and the work pass retries it with the same notice key.
create table alert_owed (
  item text primary key,
  conv text not null,
  text text not null,
  changed boolean not null default false,
  claim text,
  claim_until timestamptz,
  at timestamptz not null default now()
);
