// The core tables a flow journey writes (tasks, agents, their grants, runs and answers) beyond what `sharedWorld` restores by
// itself (the `mod_*` and `src_*` schemas, settings): a shared world puts them back to how it booted, so each test starts with
// the agents, tools and tasks of a fresh world and counts only its own rows. Not core.spend (`resetChecks`).
export const FLOW_TABLES = [
  "core.agents", "core.agent_reviews", "core.attachments", "core.attempts", "core.code_untrusted", "core.comments", "core.contexts", "core.corrections",
  "core.decisions", "core.dispositions", "core.effects", "core.event_routes", "core.grant_seeds", "core.grants", "core.inputs", "core.memory",
  "core.memory_tombstones", "core.model_outputs", "core.modules", "core.notices", "core.owner_rechecks", "core.pending",
  "core.revision_changes", "core.revisions", "core.sandbox_inputs", "core.sandboxes", "core.schedules", "core.spend_imported", "core.subscriptions", "core.summon_claims", "core.summon_releases",
  "core.task_blockers", "core.task_markers", "core.task_reads", "core.task_search", "core.task_spend_pruned", "core.tasks", "core.team_routes",
  "core.tools", "core.wakes", "core.work_items", "core.writes",
];
