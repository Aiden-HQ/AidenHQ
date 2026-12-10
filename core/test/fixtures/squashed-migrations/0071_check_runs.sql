-- A check run's receipt, signed by the reconciler at exit, and the recipe's own folder as it was when the check was asked
-- for (a tar), so a module update before launch never runs other files under the hash the receipt binds.
alter table core.sandboxes
  add column receipt jsonb,
  add column judge bytea;
