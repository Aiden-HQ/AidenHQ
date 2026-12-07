-- Each agent's own Slack app (setting `slack_agent_apps`, tokens in the secret of the same name): what proving its two tokens
-- found, kept for routing (a message to the app's bot is that agent's, by entry `slack:app:<app id>`), for the 👀 and the posts
-- (which app's bot token), and for the Board. A row exists once its socket said hello for the app the bot token names.
create table agent_apps (
  agent text primary key,
  app_id text not null unique,
  bot_user text not null unique,
  team text not null,
  state text not null default 'connected' check (state in ('connected', 'disconnected')),
  at timestamptz not null default now()
);
-- What an agent app's last attempt found when it could not start (not a row of agent_apps: nothing is routed to it).
create table agent_app_problems (
  agent text primary key,
  detail text not null,
  at timestamptz not null default now()
);
-- Whom the owner's DM `channel` is with, learned once while an agent has an app: a DM with an agent's bot is that agent's whichever
-- stream sees it first (the owner's own events or the app's), so both produce the same event.
create table dm_peers (
  channel text primary key,
  peer text not null default ''
);
