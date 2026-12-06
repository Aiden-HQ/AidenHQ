-- The Slack module's own state in mod_slack.

-- The first press on each button message (`<channel>:<message ts>`): the event that won, its label and where it points.
-- Every later press on that message, the same choice or another, applies nothing.
create table taps (
  key text primary key,
  position text not null unique,
  label text not null,
  task text,
  wait text,
  response_url text,
  message_text text,
  at timestamptz not null default now()
);

-- The owner's channel bindings (`/aiden assign-channel <agent>`): a mention of the bot in a bound channel is that agent's.
create table bindings (
  channel text primary key,
  agent text not null,
  by_user text not null,
  at timestamptz not null default now()
);
