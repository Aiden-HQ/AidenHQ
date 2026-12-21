-- An unknown write is checked on its own backoff from when it became unknown, until proof, `unsupported` or 7 days
-- (`proof_ended_at`); then its task's agent settles it, else the owner (`owner_needed_at`). `unknown_at` never moves once set,
-- so a resume claim (which touches `updated_at`) never restarts the window. `tool_calls.account`: the account a box's read
-- actually used, which an agent's read-back is bound to.
alter table core.writes add column unknown_at timestamptz, add column proof_ended_at timestamptz, add column owner_needed_at timestamptz;
update core.writes set unknown_at = updated_at where state = 'unknown';
alter table core.tool_calls add column account text;
