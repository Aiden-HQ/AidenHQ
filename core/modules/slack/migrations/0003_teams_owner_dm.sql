-- Which Slack team each signed-in account belongs to, learned from the account's own auth.test: the signed webhook names
-- a team, the runner binds a delivery to an account.
create table teams (
  account text primary key,
  team text not null,
  -- Set by each reconcile of a connected account: the newest account of a team is the one still connected.
  learned_at timestamptz not null default now()
);
create index teams_team on teams (team, learned_at desc);

-- The owner's command DM, known when they pair: the pairing code arrives in that DM.
create table owner_dm (
  owner text primary key,
  channel text not null
);

-- A pairing code the webhook received, held until its event commits (the kernel accepted the account); then redeemed once.
create table pending_pairs (
  key text primary key,
  code text not null,
  owner text not null,
  channel text not null,
  at timestamptz not null default now()
);
