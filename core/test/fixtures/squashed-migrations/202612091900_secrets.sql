-- The secret vault: one row per secret, AES-256-GCM under the install's master key (`src/modhost/vault.ts`). `box` is the
-- nonce, the ciphertext and the tag; the workspace, name and key version are its associated data, so a row moved to another
-- name or key never decrypts. `key_version` names the master key that sealed it, so a later key can re-seal rows one by one.
create table core.secrets (
  workspace_id uuid not null references core.workspaces,
  name text not null check (name ~ '^[A-Za-z0-9_][A-Za-z0-9_./-]*$' and name !~ '(^|/)\.\.(/|$)'),
  key_version smallint not null check (key_version > 0),
  box bytea not null check (length(box) >= 28),
  updated_at timestamptz not null default now(),
  primary key (workspace_id, name)
);
grant select, insert, update, delete on core.secrets to aidenhq_app;
