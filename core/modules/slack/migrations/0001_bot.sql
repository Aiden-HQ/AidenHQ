-- The owner paired with the bot (phase 4's pairing writes it): the DM owner notices go to, and the owner's Slack user id.
create table owner (
  user_id text not null,
  channel text not null
);
-- A channel assigned to an agent (phase 4's /aiden assign-channel writes it), by the agent's id.
create table bindings (
  channel text primary key,
  agent uuid not null
);
-- The bound agent's short note on its channel, with the revision a write must name and the task that wrote it.
create table channel_memory (
  channel text primary key,
  note text not null,
  revision int not null,
  updated_at timestamptz not null,
  task uuid
);
