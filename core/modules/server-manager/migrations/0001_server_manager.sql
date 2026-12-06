-- Server manager's own state in its module schema. No key, address, user name or package list is ever stored: a status row is
-- the sanitized readout, and the service holds the keys and pins in its own volume.

-- The last readout per machine (what the Servers page and the status tool show), with what the last check said a patch or a
-- reboot would act on, so a run can name the set it was shown.
create table status (
  machine text primary key,
  row jsonb not null,
  plan jsonb,
  reboot jsonb,
  fingerprint text,
  checked_at timestamptz not null
);

-- When the schedule first saw a machine (quiet start: a pass from before it was listed is never read as missed).
create table seen (
  machine text primary key,
  at timestamptz not null default now()
);

-- The durable due-slot records: written before a slot's run is offered and finished after it, so neither a restart nor a second
-- tick can offer the same slot twice. A slot offered and never finished is released after a while and is due again.
create table slots (
  machine text not null,
  kind text not null check (kind in ('security', 'full')),
  slot text not null,
  started_at timestamptz not null default now(),
  done_at timestamptz,
  ok boolean,
  detail text,
  -- A security slot whose inventory check ran while the quiet window was shut: still due, and not checked again until the window opens.
  waiting boolean not null default false,
  primary key (machine, kind, slot)
);

-- A reboot a patch (or a window that was shut) left pending: offered once, in the quiet window, within 12 hours.
create table reboots (
  machine text primary key,
  pending text not null,
  fingerprint text,
  noted_at timestamptz not null default now(),
  offered_at timestamptz
);

-- Every maintenance run: asked once under its effect key, polled to its outcome.
create table runs (
  id text primary key,
  machine text not null,
  action text not null check (action in ('patch', 'reboot')),
  mode text,
  slot text,
  -- Set once the service accepted the run: a run not yet submitted is never read as cut off.
  submitted boolean not null default false,
  state text not null check (state in ('running', 'done', 'interrupted')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome jsonb
);
create index runs_machine on runs (machine, started_at desc);
