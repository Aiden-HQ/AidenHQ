-- First-run setup tokens (plan p7 Task 7): one single-use link opens `/setup?token=`; only its hash is stored. `email` (set by
-- `setup-link --email`) binds the account to that address; `pending_user` is the owner the three steps are building, so a
-- reload or a crash resumes the same account; `consumed_at` closes the token once `finish` has signed the owner in.
create table core.setup_tokens (
  workspace_id uuid not null references core.workspaces,
  hash text primary key,
  expires_at timestamptz not null,
  email text,
  pending_user uuid,
  -- A token issued for an existing owner's recovery (`aidenhq reset`): the account it names is never removed as an unfinished first run.
  recovery boolean not null default false,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, pending_user) references core.users (workspace_id, id) on delete set null (pending_user)
);
create index setup_tokens_workspace_idx on core.setup_tokens (workspace_id);
-- One unconsumed link per workspace: issuing a new one replaces the old.
create unique index setup_tokens_one_open_idx on core.setup_tokens (workspace_id) where consumed_at is null;
