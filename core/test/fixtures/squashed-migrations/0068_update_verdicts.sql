-- The AI review's refusals of an update (plan p7 Trust): a release the reviewer found malicious is remembered by its manifest
-- digest, so no later approval, restart or pruned event log can install it. The owner's notice is only the telling.
create table core.update_refusals (
  workspace_id uuid not null references core.workspaces,
  manifest_sha256 text not null,
  release text not null,
  reason text not null,
  at timestamptz not null default now(),
  primary key (workspace_id, manifest_sha256)
);
