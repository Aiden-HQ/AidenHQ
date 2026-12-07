-- Which Slack team each signed-in account belongs to, learned from the account's own auth.test: the signed webhook names
-- a team, the runner binds a delivery to an account.
create table teams (
  account text primary key,
  team text not null
);
create index teams_team on teams (team);

-- The owner's command DM, known when they pair: the pairing code arrives in that DM.
create table owner_dm (
  owner text primary key,
  channel text not null
);
