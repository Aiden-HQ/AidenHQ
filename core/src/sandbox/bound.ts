// A run answering someone other than the owner (a bound policy) keeps its own workspace volume and package cache. `s` is the
// sandbox row; a row with no attempt or policy reads false.
export const BOUND_POLICY_SQL = `coalesce((select p.kind <> 'background'
  from core.attempts a join core.request_policies p on p.workspace_id = a.workspace_id and p.id = a.policy_id
  where a.workspace_id = s.workspace_id and a.id = s.launched_by), false)`;
