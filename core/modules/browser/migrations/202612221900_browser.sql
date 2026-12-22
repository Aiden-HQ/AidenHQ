-- Who holds the one browser. `generation` rises with every change of holder, and the service acts only for the newest it was told
-- (`acked`). `turn` counts the times the browser came free: a task that finds it taken waits for the end of the current turn.
create table control (
  one boolean primary key default true check (one),
  -- The kernel process and the browser start this row was last true for: another of either means control is asked for again.
  boot text,
  instance text,
  generation bigint not null default 0,
  acked bigint not null default 0,
  holder text not null default 'free' check (holder in ('free', 'agent', 'owner')),
  task uuid,
  viewer text,
  -- When it changed hands.
  since timestamptz not null default now(),
  -- The agent's last step, or the last time the controlling page was open.
  seen_at timestamptz not null default now(),
  turn bigint not null default 1,
  -- The step in flight, and when it must have ended.
  running text,
  running_until timestamptz,
  -- The last step may have happened: its end is not known.
  uncertain boolean not null default false,
  check ((holder = 'agent') = (task is not null)),
  check ((holder = 'owner') = (viewer is not null))
);
insert into control default values;

-- What an agent asked the owner to do in the browser. While one is open the browser is kept for it.
create table handoffs (
  id uuid primary key,
  task uuid not null,
  kind text not null check (kind in ('sign_in', 'code', 'challenge', 'blocked', 'other')),
  reason text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  -- The question reached the owner.
  asked boolean not null default false,
  outcome text,
  -- When the task knew the outcome.
  told_at timestamptz
);
create unique index handoffs_open on handoffs ((outcome is null)) where outcome is null;
create index handoffs_untold on handoffs (id) where outcome is not null and told_at is null;
create index handoffs_told on handoffs (told_at);

-- Turns that ended and whose waiting tasks are still to be woken.
create table ended_turns (
  turn bigint primary key,
  outcome text not null
);
