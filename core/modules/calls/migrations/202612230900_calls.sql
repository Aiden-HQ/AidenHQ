-- A call Aiden owes, is in, or was in. `due` waits to be joined, `live` was asked of the service, `done` is never joined again.
create table calls (
  id uuid primary key default gen_random_uuid(),
  event_id text,
  url text not null,
  title text not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  event jsonb,
  series_id text,
  manual boolean not null default false,
  -- Aiden is not a guest of the event (the owner may not add one), so it asks at the door.
  by_link boolean not null default false,
  -- The assistant's name as it was joined under, which "<name>, pause notes" answers to; muted while notes are paused.
  name text,
  muted boolean not null default false,
  -- Who else is in a live call, as last read; null is unknown, and never means anyone is still there.
  people jsonb,
  -- Questions asked in the call that wait for the owner, told first in the after-call message.
  questions jsonb not null default '[]',
  -- The questions put to the owner in their own chat about this call: closed when it ends.
  cards text[] not null default '{}',
  joined_at timestamptz,
  -- Times it went back in by itself after the connection or the browser failed.
  rejoins integer not null default 0,
  -- The recap of what was said, once Meeting notes wrote it up; the owner is told once.
  recap text,
  state text not null default 'due' check (state in ('due', 'live', 'done')),
  phase text,
  outcome text,
  -- When a due call was last held back by the one Aiden is in (or asked for by hand): only such a call is joined late.
  queued_at timestamptz,
  missing_since timestamptz,
  ended_at timestamptz,
  -- The event position whose pass reported this call to the owner, and handed its transcript over: a replay says the same.
  told text,
  handed text,
  created_at timestamptz not null default now()
);
create unique index calls_occurrence on calls (event_id, starts_at);
create unique index calls_one_live on calls (state) where state = 'live';

-- The next week's calls with a Meet link, as the last look at the calendar found them.
create table upcoming (
  id text primary key,
  series_id text,
  title text not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  url text not null,
  guest boolean not null,
  -- Whether the owner may put Aiden on the guest list.
  can_add boolean not null,
  mine boolean not null,
  organizer text
);

-- The owner's word on an event or a whole series: join, don't, or (null) asked, with the question open `until` then.
create table wanted (
  key text primary key,
  answer boolean,
  until timestamptz,
  at timestamptz not null default now()
);

-- What was said and typed, the assistant's own words included: final caption lines and chat messages, as untrusted text.
create table lines (
  call_id uuid not null references calls (id) on delete cascade,
  key text not null,
  seq bigint generated always as identity,
  person text not null,
  chat boolean not null default false,
  text text not null,
  at timestamptz not null default now(),
  primary key (call_id, key)
);

create table control (
  one boolean primary key default true check (one),
  paused boolean not null default false,
  refusals integer not null default 0,
  -- The signed-in account's address as the service read it; whether the calendar could be read; the sign-out already told.
  address text,
  calendar boolean,
  signed_out_told boolean not null default false,
  -- The service start the listener reads, and how far into its events it got.
  boot text,
  after bigint not null default 0
);
insert into control default values;
