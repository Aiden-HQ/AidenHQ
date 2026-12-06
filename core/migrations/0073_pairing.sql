-- Code pairing: which identity on an attesting connection is the owner's (a Telegram chat, a Slack user). The owner mints
-- a one-time code on the Board; the connection's module redeems it with the identity that sent it.

-- A minted code, kept only as its hash, for 15 minutes, used once.
create table core.pairing_codes (
  workspace_id uuid not null references core.workspaces,
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  connection text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  primary key (workspace_id, hash)
);
-- One live code per connection: minting again replaces the unused one, so an older code can't pair later.
create unique index pairing_codes_live on core.pairing_codes (workspace_id, connection) where used_at is null;

-- The owner's identity on each paired connection; pairing again replaces it.
create table core.connection_owners (
  workspace_id uuid not null references core.workspaces,
  connection text not null,
  identity text not null check (char_length(identity) between 1 and 200),
  paired_at timestamptz not null default now(),
  primary key (workspace_id, connection)
);
