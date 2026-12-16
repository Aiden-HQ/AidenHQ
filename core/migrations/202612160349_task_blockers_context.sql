-- What a blocked task resumes with: the waiting run's effective scope and request provenance when it blocked, so
-- the unblocked wake keeps that context instead of inheriting the closing run's. Null = the task's own scope/policy.
alter table core.task_blockers add column tools text[],
  add column policy_id uuid, add column ask_id uuid,
  add foreign key (workspace_id, policy_id) references core.request_policies(workspace_id, id),
  add foreign key (workspace_id, ask_id) references core.asks(workspace_id, id);
