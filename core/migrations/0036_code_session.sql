-- What `code_session` needs on the sandbox record: the model provider a session runs on (OpenRouter until a plan
-- provider's harness arm is measured), the result collect returned (so a replayed collect returns it again), and when
-- the reconciler removed a finished run's containers (its folder stays for `continue` until retention purges it).
alter table core.sandboxes
  add column provider text not null default 'openrouter',
  add column code_result jsonb,
  add column removed_at timestamptz;
create index sandboxes_unremoved on core.sandboxes (state) where state in ('exited', 'collected') and removed_at is null;
