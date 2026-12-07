// Which local core tools an agent is offered beyond the ones every run has. A granted tool is offered only to an agent
// whose module grants it (`core: [<tool>]`), like any connection's tool; a settler tool also to the settler (the agent of
// the module providing fleet_ops). Each tool checks its own authority again when it runs.

export const GRANTED_TOOLS: ReadonlySet<string> = new Set([
  "fleet_status",
  "fleet_costs",
  "fleet_catalog",
  "fleet_control",
  "chat_open",
  "app_request_from_owner",
  "task_stale",
  "task_snooze",
  "task_recurring",
  "task_merge",
  "task_pass_on",
]);
export const SETTLER_TOOLS: ReadonlySet<string> = new Set(["fleet_status"]);
