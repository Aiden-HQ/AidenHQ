-- The one sign-in whose listen holds the app's Socket Mode connection (an app-level token allows one consumer: a second splits
-- Slack's events). Each listen of an account in the bot's workspace claims it and renews it while it runs; a holder that stops
-- (a disconnected account, a dead worker) is replaced once its beat is old. A delivery is bound to the holder's account.
create table socket_holder (
  team text primary key,
  account text not null,
  beat_at timestamptz not null default now()
);
