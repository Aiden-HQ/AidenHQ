-- The field a write signed and the exact signature appended at intent: the executor checks the text it sends against
-- this, whatever the signature template says by then.
alter table core.writes add column signed jsonb;

-- A module's own write tool ran: written by the kernel in the transaction that records the worker's answer, so a
-- restart proves the write delivered. Module logins hold no rights on core, so no module can write one.
create table core.module_receipts (
  workspace_id uuid not null references core.workspaces,
  effect_key text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, effect_key)
);
