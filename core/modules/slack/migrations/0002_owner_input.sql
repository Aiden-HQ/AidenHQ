-- The owner's button presses, in mod_slack.

-- Each press's response_url, written by the Slack source under the press's trigger id, so the capability to edit the
-- pressed message never rides in the event log.
create table responses (
  trigger text primary key,
  url text not null,
  at timestamptz not null default now()
);

-- The first press on each button message (`<channel>:<message ts>`): the event that won, its label, where it points and,
-- once the kernel answered, its outcome. Every later press on that message applies nothing.
create table taps (
  key text primary key,
  position text not null unique,
  trigger text not null,
  label text not null,
  task text not null,
  wait text,
  -- The pressed message as Slack sent it (`text`, `blocks`), so an edit keeps everything but its buttons.
  message jsonb,
  outcome text check (outcome in ('applied', 'refused')),
  at timestamptz not null default now()
);
