-- The field a write signed and the exact signature appended at intent: the executor checks the text it sends against
-- this, whatever the signature template says by then.
alter table core.writes add column signed jsonb;

-- A module's own write tool ran: written by the kernel the moment the worker answers, so a
-- restart proves the write delivered. Module logins hold no rights on core, so no module can write one.
create table core.module_receipts (
  workspace_id uuid not null references core.workspaces,
  effect_key text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (workspace_id, effect_key),
  foreign key (workspace_id, effect_key) references core.writes (workspace_id, effect_key) on delete cascade
);

-- Why a vendor tool is held off: it is gone upstream, no longer takes its signed field as text, or no longer says it
-- only reads. The catalog sets and clears it; the loop never offers such a tool and `authorize` refuses it.
alter table core.tools add column drift text;

-- A connection's problem (a drifted tool) can stand beside its sign-in state; `problem` status still needs its text.
alter table core.connections drop constraint connections_check, add constraint connections_problem check (status <> 'problem' or problem is not null);
